import { NextRequest, NextResponse } from 'next/server'
import { normalizeShopDomain } from '@/lib/shopify/admin-client'
import {
  refreshShopifyBillingFromAdmin,
  shopifySyncAllowedForVendor,
} from '@/lib/shopify/billing'
import {
  requireLinkedChannelShop,
  withChannelShopCookie,
} from '@/lib/shopify/require-linked-channel'
import { reconcilePublishedChannelProducts } from '@/lib/shopify/reconcile-published'
import {
  getValidShopAccessToken,
  loadShopifyShopByDomain,
} from '@/lib/shopify/sync-workshops'

/**
 * Kick a channel full sync (published catalog) + direct channel product pull.
 * Used from Sales Channel Admin “Sync published products” and auto-import.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { shop?: string }
  const shop = normalizeShopDomain(body.shop)
  if (!shop) {
    return NextResponse.json({ error: 'Missing shop' }, { status: 400 })
  }

  const ctx = await requireLinkedChannelShop(request, shop)
  if (ctx instanceof NextResponse) return ctx
  const { admin, vendor } = ctx
  let shopRow = ctx.shopRow

  let billingOk = await shopifySyncAllowedForVendor({
    admin,
    vendorId: vendor.id,
    shopDomain: shopRow.shop_domain,
    billingStatus: shopRow.billing_status,
  })

  // Reconnect / reinstall can leave billing_status stale while Shopify still has an active trial.
  if (!billingOk) {
    try {
      const accessToken = await getValidShopAccessToken(admin, shopRow)
      const refreshed = await refreshShopifyBillingFromAdmin({
        admin,
        shopId: shopRow.id,
        vendorId: vendor.id,
        shopDomain: shopRow.shop_domain,
        accessToken,
      })
      billingOk = refreshed === 'active'
      if (billingOk) {
        shopRow = (await loadShopifyShopByDomain(admin, shop)) ?? shopRow
      }
    } catch (e) {
      console.error('[shopify] billing refresh before sync', e)
    }
  }

  if (!billingOk) {
    return NextResponse.json(
      {
        error: 'Approve Shopify Sync billing first.',
        needs_billing: true,
      },
      { status: 402 }
    )
  }

  try {
    const result = await reconcilePublishedChannelProducts({
      admin,
      shopRow,
      accountName: vendor.business_name,
    })

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          channel_gid: result.channel_gid ?? null,
        },
        { status: result.status ?? 500 }
      )
    }

    return withChannelShopCookie(
      NextResponse.json({
        ok: true,
        channel_gid: result.channel_gid,
        feed_ok: true,
        feed_error: null,
        warning: result.warning,
        upserted: result.upserted,
        skipped: result.skipped,
        skipped_no_datetime: result.skipped,
        published: {
          upserted: result.upserted,
          channel_product_ids: result.found,
          skipped: result.skipped,
          sample_titles: result.sample_titles,
        },
      }),
      shop
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Sync failed'
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
