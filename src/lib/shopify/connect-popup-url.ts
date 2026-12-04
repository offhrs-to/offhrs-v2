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

export const SHOPIFY_CONNECT_POPUP_NAME = 'offhrs-connect'

/** True when this document is served under Shopify Admin’s /apps/… chrome. */
export function isShopifyAdminAppChrome(): boolean {
  if (typeof window === 'undefined') return false
  const { hostname, pathname } = window.location
  return hostname === 'admin.shopify.com' && pathname.includes('/apps/')
}

/**
 * True when this window was opened as the AccountConnection popup (or still has an opener).
 * Full channel UI must not render here — browsers often block window.close() on Admin chrome.
 */
export function isShopifyConnectPopupShell(): boolean {
  if (typeof window === 'undefined') return false
  if (window.name === SHOPIFY_CONNECT_POPUP_NAME) return true
  try {
    if (window.opener && !window.opener.closed) return true
  } catch {
    // cross-origin opener still means we're a popup
    return true
  }
  return false
}

/** Keep trying to close; focus opener so the merchant sees the real Admin tab. */
export function tryCloseConnectPopup(): boolean {
  try {
    if (window.opener && !window.opener.closed) {
      try {
        window.opener.focus()
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  try {
    window.close()
  } catch {
    // ignore
  }
  return Boolean(typeof window !== 'undefined' && window.closed)
}
