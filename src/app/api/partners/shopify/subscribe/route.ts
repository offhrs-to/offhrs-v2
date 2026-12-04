import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { NextResponse } from 'next/server'
import {
  persistShopifyBillingStatus,
  shopifyAppPricingPlansUrl,
  shopifySyncAllowedForVendor,
} from '@/lib/shopify/billing'
import {
  loadShopifyShopForVendor,
} from '@/lib/shopify/sync-workshops'
import { SHOPIFY_SYNC_PLAN_LABEL_WITH_TRIAL } from '@/lib/partner-pricing'
import { NextRequest } from 'next/server'

/**
 * Start / change Shopify Sync via Shopify App Pricing plan picker.
 * Merchants select Free or offhrs-sync on Shopify’s hosted page; welcome redirect hits billing/callback.
 */
export async function POST(request: NextRequest) {
  void request
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const admin = createAdminClient()
  if (!admin) return NextResponse.json({ error: 'Server error' }, { status: 500 })

  const { data: vendor } = await admin.from('vendor_profiles').select('id').eq('user_id', user.id).single()
  if (!vendor) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })

  const shop = await loadShopifyShopForVendor(admin, vendor.id)
  if (!shop) {
    return NextResponse.json({ error: 'Connect Shopify before subscribing to Sync.' }, { status: 400 })
  }

  if (
    await shopifySyncAllowedForVendor({
      admin,
      vendorId: vendor.id,
      shopDomain: shop.shop_domain,
      billingStatus: shop.billing_status,
    })
  ) {
    return NextResponse.json({
      already_active: true,
      billing_status: 'active',
      plan: SHOPIFY_SYNC_PLAN_LABEL_WITH_TRIAL,
      confirmation_url: shopifyAppPricingPlansUrl(shop.shop_domain),
    })
  }

  try {
    await persistShopifyBillingStatus(admin, shop.id, {
      billingStatus: 'pending',
      appSubscriptionGid: shop.app_subscription_gid ?? null,
    })

    return NextResponse.json({
      confirmation_url: shopifyAppPricingPlansUrl(shop.shop_domain),
      billing_status: 'pending',
      plan: SHOPIFY_SYNC_PLAN_LABEL_WITH_TRIAL,
      pricing: 'app_pricing',
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Subscribe failed'
    console.error('[shopify] subscribe', e)
    return NextResponse.json({ error: message }, { status: 502 })
  }
}
