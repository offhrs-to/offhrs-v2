import type { SupabaseClient } from '@supabase/supabase-js'
import {
  PARTNER_TRIAL_DAYS,
  SHOPIFY_FREE_PLAN_HANDLE,
  SHOPIFY_SYNC_INVOICE_NAME,
  SHOPIFY_SYNC_MONTHLY_CAD,
  SHOPIFY_SYNC_PLAN_HANDLE,
  SHOPIFY_SYNC_PLAN_NAME,
} from '@/lib/partner-pricing'
import { shopifyAdminGraphql } from './admin-client'

type Admin = SupabaseClient

export type ShopifyBillingStatus =
  | 'none'
  | 'pending'
  | 'active'
  | 'cancelled'
  | 'declined'
  | 'expired'
  | 'frozen'

const CREATE_SUBSCRIPTION = `
  mutation AppSubscriptionCreate(
    $name: String!
    $returnUrl: URL!
    $test: Boolean
    $trialDays: Int
    $lineItems: [AppSubscriptionLineItemInput!]!
  ) {
    appSubscriptionCreate(
      name: $name
      returnUrl: $returnUrl
      test: $test
      trialDays: $trialDays
      lineItems: $lineItems
    ) {
      confirmationUrl
      appSubscription {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`

const ACTIVE_SUBSCRIPTIONS = `
  query ActiveAppSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        test
        currentPeriodEnd
      }
    }
  }
`

const SUBSCRIPTION_BY_ID = `
  query AppSubscription($id: ID!) {
    node(id: $id) {
      ... on AppSubscription {
        id
        name
        status
        test
      }
    }
  }
`

/**
 * App handle used in Admin /charges/{handle}/pricing_plans and /apps/{handle}/…
 * Partner Dashboard / Admin use `offhrs-1` (not the display name `offhrs`).
 */
export function shopifyAppHandle(): string {
  return process.env.SHOPIFY_APP_HANDLE?.trim() || 'offhrs-1'
}

/**
 * Shopify-hosted plan / billing page for this app.
 * https://admin.shopify.com/store/{store}/charges/{appHandle}/pricing_plans
 */
export function shopifyAppPricingPlansUrl(shopDomain: string): string {
  const storeHandle = shopDomain.replace(/\.myshopify\.com$/i, '')
  return `https://admin.shopify.com/store/${storeHandle}/charges/${shopifyAppHandle()}/pricing_plans`
}

/** Merchant Admin → Settings → Bills (application charge history). */
export function shopifyAdminBillsUrl(shopDomain: string): string {
  const storeHandle = shopDomain.replace(/\.myshopify\.com$/i, '')
  return `https://admin.shopify.com/store/${storeHandle}/settings/billing`
}

export function isShopifySyncPlanHandle(handle: string | null | undefined): boolean {
  if (!handle?.trim()) return false
  return handle.trim().toLowerCase() === SHOPIFY_SYNC_PLAN_HANDLE
}

export function isShopifyFreePlanHandle(handle: string | null | undefined): boolean {
  if (!handle?.trim()) return false
  const h = handle.trim().toLowerCase()
  return h === SHOPIFY_FREE_PLAN_HANDLE || h === 'free-test-plan' || h.startsWith('free')
}

/** True when an App Pricing / Billing API subscription name is the paid Sync plan. */
export function isShopifySyncSubscriptionName(name: string | null | undefined): boolean {
  if (!name?.trim()) return false
  const n = name.trim().toLowerCase()
  if (n === SHOPIFY_SYNC_INVOICE_NAME.toLowerCase()) return true
  if (n === SHOPIFY_SYNC_PLAN_NAME.toLowerCase()) return true
  // Paid plan invoice name is "offhrs sync"; avoid matching a free plan titled only "Free".
  return /\boffhrs\s*sync\b/.test(n) || (/\bsync\b/.test(n) && !/\bfree\b/.test(n))
}

/**
 * Dev/test charges for Billing API.
 * - SHOPIFY_BILLING_TEST=true|false forces the flag
 * - Partner development stores must use test:true or approval fails in review
 * - Otherwise: false in production, true elsewhere
 */
export function shopifyBillingTestMode(opts?: { partnerDevelopment?: boolean }): boolean {
  const v = process.env.SHOPIFY_BILLING_TEST?.trim().toLowerCase()
  if (v === 'false' || v === '0' || v === 'no') return false
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (opts?.partnerDevelopment) return true
  return process.env.NODE_ENV !== 'production'
}

const SHOP_PLAN_QUERY = `
  query OffhrsShopPlan {
    shop {
      plan {
        partnerDevelopment
        displayName
      }
    }
  }
`

export async function fetchShopifyShopIsPartnerDevelopment(opts: {
  shop: string
  accessToken: string
}): Promise<boolean> {
  try {
    const data = await shopifyAdminGraphql<{
      shop: { plan: { partnerDevelopment: boolean; displayName: string } | null } | null
    }>({
      shop: opts.shop,
      accessToken: opts.accessToken,
      query: SHOP_PLAN_QUERY,
    })
    return Boolean(data.shop?.plan?.partnerDevelopment)
  } catch {
    return false
  }
}

/** Comma-separated myshopify domains that skip paid Sync (e.g. offhrs-test). */
export function isShopifySyncCompedShop(shopDomain: string): boolean {
  const raw = process.env.SHOPIFY_SYNC_COMPED_SHOPS?.trim()
  if (!raw) return false
  const set = new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
  return set.has(shopDomain.trim().toLowerCase())
}

export function shopifyBillingAllowsSync(opts: {
  billingStatus: string | null | undefined
  shopDomain: string
  /** Full License Stripe comps Sync without a Shopify App charge. */
  fullLicenseComped?: boolean
}): boolean {
  if (opts.fullLicenseComped) return true
  if (isShopifySyncCompedShop(opts.shopDomain)) return true
  return opts.billingStatus === 'active'
}

/**
 * Resolve whether Sync is allowed for this shop + vendor.
 * Full License (Stripe) comps Shopify Sync; otherwise require active Shopify App Billing.
 */
export async function shopifySyncAllowedForVendor(opts: {
  admin: Admin
  vendorId: string
  shopDomain: string
  billingStatus: string | null | undefined
}): Promise<boolean> {
  const { vendorHasFullLicensePlan } = await import('@/lib/partner-access')
  const fullLicenseComped = await vendorHasFullLicensePlan(opts.admin, opts.vendorId)
  return shopifyBillingAllowsSync({
    billingStatus: opts.billingStatus,
    shopDomain: opts.shopDomain,
    fullLicenseComped,
  })
}

export function mapShopifySubscriptionStatus(
  status: string | null | undefined
): ShopifyBillingStatus {
  switch ((status ?? '').toUpperCase()) {
    case 'ACTIVE':
      return 'active'
    case 'PENDING':
      return 'pending'
    case 'DECLINED':
      return 'declined'
    case 'EXPIRED':
      return 'expired'
    case 'FROZEN':
      return 'frozen'
    case 'CANCELLED':
    case 'CANCELED':
      return 'cancelled'
    default:
      return 'none'
  }
}

/**
 * Create a recurring Sync charge via Billing API and return Shopify's approval URL.
 * Used for App Store 1.2.2 (accept / decline / re-request on reinstall).
 */
export async function createShopifySyncSubscription(opts: {
  shop: string
  accessToken: string
  returnUrl: string
  /** Override test charge flag; when omitted, inferred from env + shop plan. */
  test?: boolean
}): Promise<{ confirmationUrl: string; subscriptionGid: string; test: boolean }> {
  const partnerDevelopment =
    opts.test === undefined
      ? await fetchShopifyShopIsPartnerDevelopment({
          shop: opts.shop,
          accessToken: opts.accessToken,
        })
      : false
  const test =
    opts.test ?? shopifyBillingTestMode({ partnerDevelopment })

  const data = await shopifyAdminGraphql<{
    appSubscriptionCreate: {
      confirmationUrl: string | null
      appSubscription: { id: string; status: string } | null
      userErrors: Array<{ field: string[] | null; message: string }>
    }
  }>({
    shop: opts.shop,
    accessToken: opts.accessToken,
    query: CREATE_SUBSCRIPTION,
    variables: {
      name: SHOPIFY_SYNC_PLAN_NAME,
      returnUrl: opts.returnUrl,
      test,
      trialDays: PARTNER_TRIAL_DAYS,
      lineItems: [
        {
          plan: {
            appRecurringPricingDetails: {
              price: {
                amount: SHOPIFY_SYNC_MONTHLY_CAD,
                currencyCode: 'CAD',
              },
              interval: 'EVERY_30_DAYS',
            },
          },
        },
      ],
    },
  })

  const result = data.appSubscriptionCreate
  const errors = result?.userErrors ?? []
  if (errors.length) {
    throw new Error(errors.map((e) => e.message).join('; '))
  }
  if (!result?.confirmationUrl || !result.appSubscription?.id) {
    throw new Error('Shopify did not return a confirmation URL for the Sync plan')
  }
  return {
    confirmationUrl: result.confirmationUrl,
    subscriptionGid: result.appSubscription.id,
    test,
  }
}

export async function fetchActiveAppSubscriptions(opts: {
  shop: string
  accessToken: string
}): Promise<Array<{ id: string; name: string; status: string }>> {
  const data = await shopifyAdminGraphql<{
    currentAppInstallation: {
      activeSubscriptions: Array<{ id: string; name: string; status: string }>
    } | null
  }>({
    shop: opts.shop,
    accessToken: opts.accessToken,
    query: ACTIVE_SUBSCRIPTIONS,
  })
  return data.currentAppInstallation?.activeSubscriptions ?? []
}

export async function fetchAppSubscriptionById(opts: {
  shop: string
  accessToken: string
  subscriptionGid: string
}): Promise<{ id: string; name: string; status: string } | null> {
  const data = await shopifyAdminGraphql<{
    node: { id: string; name: string; status: string } | null
  }>({
    shop: opts.shop,
    accessToken: opts.accessToken,
    query: SUBSCRIPTION_BY_ID,
    variables: { id: opts.subscriptionGid },
  })
  return data.node
}

export async function persistShopifyBillingStatus(
  admin: Admin,
  shopId: string,
  opts: {
    billingStatus: ShopifyBillingStatus
    appSubscriptionGid?: string | null
  }
): Promise<void> {
  const payload: Record<string, unknown> = {
    billing_status: opts.billingStatus,
    updated_at: new Date().toISOString(),
  }
  if (opts.appSubscriptionGid !== undefined) {
    payload.app_subscription_gid = opts.appSubscriptionGid
  }
  if (opts.billingStatus === 'active') {
    payload.billing_confirmed_at = new Date().toISOString()
    payload.sync_enabled = true
  } else if (
    opts.billingStatus === 'cancelled' ||
    opts.billingStatus === 'declined' ||
    opts.billingStatus === 'expired' ||
    opts.billingStatus === 'frozen'
  ) {
    payload.sync_enabled = false
  }

  const { error } = await admin.from('vendor_shopify_shops').update(payload).eq('id', shopId)
  if (error) throw new Error(`Failed to update Shopify billing: ${error.message}`)
}

/** After Sync billing activates, unlock partner Settings for Sync-only vendors (no Stripe Lite/Pro). */
export async function ensureVendorActiveForShopifySync(
  admin: Admin,
  vendorId: string
): Promise<void> {
  const { data: vendor } = await admin
    .from('vendor_profiles')
    .select('id, status')
    .eq('id', vendorId)
    .maybeSingle()
  if (!vendor) return
  if (vendor.status === 'trialing' || vendor.status === 'active' || vendor.status === 'past_due') {
    return
  }
  await admin
    .from('vendor_profiles')
    .update({ status: 'active', updated_at: new Date().toISOString() })
    .eq('id', vendorId)
}

/** Refresh billing_status from Shopify Admin API active subscriptions. */
export async function refreshShopifyBillingFromAdmin(opts: {
  admin: Admin
  shopId: string
  vendorId: string
  shopDomain: string
  accessToken: string
}): Promise<ShopifyBillingStatus> {
  if (isShopifySyncCompedShop(opts.shopDomain)) {
    await persistShopifyBillingStatus(opts.admin, opts.shopId, {
      billingStatus: 'active',
      appSubscriptionGid: null,
    })
    await ensureVendorActiveForShopifySync(opts.admin, opts.vendorId)
    return 'active'
  }

  const subs = await fetchActiveAppSubscriptions({
    shop: opts.shopDomain,
    accessToken: opts.accessToken,
  })
  const syncSub =
    subs.find((s) => s.status === 'ACTIVE' && isShopifySyncSubscriptionName(s.name)) ||
    subs.find((s) => isShopifySyncSubscriptionName(s.name)) ||
    null

  if (syncSub && syncSub.status === 'ACTIVE') {
    await persistShopifyBillingStatus(opts.admin, opts.shopId, {
      billingStatus: 'active',
      appSubscriptionGid: syncSub.id,
    })
    await ensureVendorActiveForShopifySync(opts.admin, opts.vendorId)
    return 'active'
  }

  // Free (or other non-Sync) App Pricing plan — keep charge history, but Sync stays locked.
  const otherActive = subs.find((s) => s.status === 'ACTIVE') || null
  if (otherActive) {
    await persistShopifyBillingStatus(opts.admin, opts.shopId, {
      billingStatus: 'cancelled',
      appSubscriptionGid: otherActive.id,
    })
    return 'cancelled'
  }

  const status = syncSub ? mapShopifySubscriptionStatus(syncSub.status) : 'none'
  await persistShopifyBillingStatus(opts.admin, opts.shopId, {
    billingStatus: status === 'none' ? 'none' : status,
    appSubscriptionGid: syncSub?.id ?? null,
  })
  return status === 'none' ? 'none' : status
}
