/** Public app origin for AccountConnection popups (must not be admin.shopify.com). */
export function offhrsAppOrigin(): string {
  const env = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/$/, '')
  if (env) return env
  if (typeof window !== 'undefined') {
    const { hostname, origin } = window.location
    if (hostname === 'admin.shopify.com' || hostname.endsWith('.myshopify.com')) {
      return 'https://offhrs.app'
    }
    return origin
  }
  return 'https://offhrs.app'
}

/** True when this document is served under Shopify Admin’s /apps/… chrome. */
export function isShopifyAdminAppChrome(): boolean {
  if (typeof window === 'undefined') return false
  const { hostname, pathname } = window.location
  return hostname === 'admin.shopify.com' && pathname.includes('/apps/')
}

/**
 * Leave the connect completion UI: close a real popup, or navigate Admin back to channel home.
 */
export function exitShopifyConnectUi(opts: {
  shop: string
  host?: string | null
  error?: string | null
}): void {
  try {
    window.close()
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && window.closed) return

  const params = new URLSearchParams()
  if (opts.shop) params.set('shop', opts.shop)
  if (opts.host) params.set('host', opts.host)
  if (opts.error) params.set('shopify_error', opts.error)
  else params.set('shopify_connected', '1')

  if (isShopifyAdminAppChrome()) {
    // e.g. /store/x/apps/offhrs-1/shopify/popup-done → /store/x/apps/offhrs-1/shopify
    const homePath = window.location.pathname.replace(/\/shopify\/popup-done\/?$/, '/shopify')
    const target = `${homePath}?${params.toString()}`
    try {
      if (window.top && window.top !== window) {
        window.top.location.assign(target)
        return
      }
    } catch {
      // fall through
    }
    window.location.replace(target)
    return
  }

  window.location.replace(`${offhrsAppOrigin()}/shopify?${params.toString()}`)
}
