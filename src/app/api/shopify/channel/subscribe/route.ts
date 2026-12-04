import { NextRequest, NextResponse } from 'next/server'
import { normalizeShopDomain } from '@/lib/shopify/admin-client'
import {
  requireLinkedChannelShop,
  withChannelShopCookie,
} from '@/lib/shopify/require-linked-channel'
import {
  persistShopifyBillingStatus,
  refreshShopifyBillingFromAdmin,
  shopifyAppPricingPlansUrl,
  shopifySyncAllowedForVendor,
} from '@/lib/shopify/billing'
import { getValidShopAccessToken } from '@/lib/shopify/sync-workshops'

/**
 * Start / change Sync billing from the embedded sales channel Admin UI.
 * Uses Shopify App Pricing hosted plan picker (not Billing API appSubscriptionCreate).
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { shop?: string; host?: string }
  const shop = normalizeShopDomain(body.shop)
  if (!shop) {
    return NextResponse.json({ error: 'Missing shop' }, { status: 400 })
  }

  const ctx = await requireLinkedChannelShop(request, shop)
  if (ctx instanceof NextResponse) return ctx
  const { admin, shopRow, vendor } = ctx

  if (
    await shopifySyncAllowedForVendor({
      admin,
      vendorId: vendor.id,
      shopDomain: shopRow.shop_domain,
      billingStatus: shopRow.billing_status,
    })
  ) {
    return withChannelShopCookie(
      NextResponse.json({
        error: 'Sync plan already active.',
        alreadyActive: true,
        confirmationUrl: shopifyAppPricingPlansUrl(shopRow.shop_domain),
      }),
      shop
    )
  }

  try {
    const accessToken = await getValidShopAccessToken(admin, shopRow)

    // First approval may have succeeded on Shopify while our DB stayed pending.
    const refreshed = await refreshShopifyBillingFromAdmin({
      admin,
      shopId: shopRow.id,
      vendorId: vendor.id,
      shopDomain: shopRow.shop_domain,
      accessToken,
    })
    if (refreshed === 'active') {
      return withChannelShopCookie(
        NextResponse.json({
          alreadyActive: true,
          billing_status: 'active',
          confirmationUrl: shopifyAppPricingPlansUrl(shopRow.shop_domain),
        }),
        shop
      )
    }

    await persistShopifyBillingStatus(admin, shopRow.id, {
      billingStatus: 'pending',
      appSubscriptionGid: shopRow.app_subscription_gid ?? null,
    })

    const confirmationUrl = shopifyAppPricingPlansUrl(shopRow.shop_domain)
    return withChannelShopCookie(
      NextResponse.json({
        confirmationUrl,
        pricing: 'app_pricing',
        billing_status: 'pending',
      }),
      shop
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'subscribe_failed'
    console.error('[shopify channel] subscribe', e)
    return NextResponse.json({ error: msg.slice(0, 200) }, { status: 500 })
  }
}
