import type { SupabaseClient } from '@supabase/supabase-js'
import { bootstrapOffhrsChannelFeeds } from '@/lib/shopify/bootstrap-channel'
import { triggerOffhrsChannelFullSync } from '@/lib/shopify/channel-connection'
import {
  loadShopifyShopByDomain,
  syncPublishedChannelProductsForShop,
  type ShopifyShopRow,
} from '@/lib/shopify/sync-workshops'

export type ReconcilePublishedResult =
  | {
      ok: true
      channel_gid: string
      upserted: number
      skipped: number
      found: number
      sample_titles: string[]
      warning?: string
    }
  | {
      ok: false
      error: string
      channel_gid?: null
      status?: number
    }

/**
 * Pull products published to the offhrs channel into bookable sessions.
 * Shared by the Sync button and automatic reconcile (status / channel home).
 */
export async function reconcilePublishedChannelProducts(opts: {
  admin: SupabaseClient
  shopRow: ShopifyShopRow
  accountName?: string | null
}): Promise<ReconcilePublishedResult> {
  const { admin, shopRow, accountName } = opts

  await bootstrapOffhrsChannelFeeds(admin, shopRow, {
    accountName: accountName ?? undefined,
    // Direct product pull below is the source of truth — don't await a duplicate feed sync.
    triggerFullSync: false,
  })

  const fresh = await loadShopifyShopByDomain(admin, shopRow.shop_domain)
  if (!fresh?.shopify_channel_gid) {
    return {
      ok: false,
      status: 422,
      channel_gid: null,
      error:
        'Could not create the offhrs channel connection. Ensure the store has a Canada market with Online Store, then try again.',
    }
  }

  // Kick Shopify feed sync in the background; don't block the merchant UI on it.
  void triggerOffhrsChannelFullSync(admin, fresh).then((feed) => {
    if (!feed.ok) console.error('[shopify] channel sync API', feed.error)
  })

  const published = await syncPublishedChannelProductsForShop(admin, fresh)
  const found = published.total_product_ids
  const upserted = published.upserted
  const skipped = published.skipped

  if (found === 0) {
    return {
      ok: true,
      channel_gid: fresh.shopify_channel_gid,
      upserted,
      skipped,
      found,
      sample_titles: published.sample_titles,
      warning:
        'Shopify reports 0 products published to offhrs. Open the product → Publishing (sliders) → enable offhrs specifically (not only Online Store / Shop / POS), then Save. Listings import automatically when you return here.',
    }
  }

  if (upserted === 0) {
    return {
      ok: true,
      channel_gid: fresh.shopify_channel_gid,
      upserted,
      skipped,
      found,
      sample_titles: published.sample_titles,
      warning: `Found ${found} published product(s) (${published.sample_titles.slice(0, 2).join('; ') || 'untitled'}) but 0 sessions available (${skipped} skipped — usually missing session date/time). Each variant needs a full date+time like "September 30, 2026 12:00 PM", a Date metafield, or offhrs.starts_at. Details also appear as product feedback in Shopify Admin.`,
    }
  }

  return {
    ok: true,
    channel_gid: fresh.shopify_channel_gid,
    upserted,
    skipped,
    found,
    sample_titles: published.sample_titles,
  }
}

/** True when Shopify has published products but offhrs has no live sessions yet. */
export function shouldAutoReconcilePublishedGap(opts: {
  billingActive: boolean
  publishedProductCount: number | null | undefined
  syncedSessionCount: number
  lastSyncedAt: string | null | undefined
  /** Minimum gap between automatic reconciles (ms). */
  minIntervalMs?: number
}): boolean {
  const {
    billingActive,
    publishedProductCount,
    syncedSessionCount,
    lastSyncedAt,
    minIntervalMs = 45_000,
  } = opts
  if (!billingActive) return false
  if ((publishedProductCount ?? 0) <= 0) return false
  if (syncedSessionCount > 0) return false
  if (!lastSyncedAt) return true
  const age = Date.now() - new Date(lastSyncedAt).getTime()
  if (Number.isNaN(age)) return true
  return age >= minIntervalMs
}
