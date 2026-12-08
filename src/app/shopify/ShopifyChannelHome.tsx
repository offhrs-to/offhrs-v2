'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AccountConnection,
  AppProvider,
  Banner,
  BlockStack,
  Button,
  Card,
  InlineStack,
  Layout,
  Link,
  Page,
  Text,
} from '@shopify/polaris'
import enTranslations from '@shopify/polaris/locales/en.json'
import '@shopify/polaris/build/esm/styles.css'
import {
  SHOPIFY_SYNC_COMMISSION_SENTENCE,
  SHOPIFY_SYNC_PLAN_LABEL,
  PARTNER_TRIAL_LABEL,
} from '@/lib/partner-pricing'
import { createClient } from '@/lib/supabase/browser'
import { shopDomainFromHostParam } from '@/lib/shopify/shop-domain'
import { getShopifyIdToken } from '@/lib/shopify/app-bridge-id-token'
import {
  SHOPIFY_POPUP_CONNECTED_MESSAGE,
  type ShopifyPopupConnectedMessage,
} from '@/lib/shopify/popup-session'
import { finishShopifyConnectPopup, SHOPIFY_CONNECT_BROADCAST } from '@/lib/shopify/finish-popup'
import {
  isShopifyConnectPopupShell,
  offhrsAppOrigin,
  SHOPIFY_CONNECT_POPUP_NAME,
  tryCloseConnectPopup,
} from '@/lib/shopify/connect-popup-url'

type ChannelStatus = {
  connected: boolean
  session_matches?: boolean
  shop_domain?: string
  billing_status?: string
  billing_active?: boolean
  billing_comped?: boolean
  synced_session_count?: number
  published_session_count?: number
  published_product_count?: number | null
  channel_connected?: boolean
  products_admin_url?: string
  bulk_publications_url?: string
  pricing_plans_url?: string
  bills_url?: string
  last_synced_at?: string | null
  plan_label?: string
  partner_business_name?: string | null
  partner_email?: string | null
  needs_scope_update?: boolean
  auto_reconcile?: {
    attempted?: boolean
    upserted?: number
    skipped?: number
    warning?: string
    error?: string
  }
}

type LastSyncSummary = {
  upserted: number
  skipped: number
  warning?: string
}

type Props = {
  apiKey: string
  shop: string
  host: string
  idTokenQuery: string | null
  connectedQuery: string | null
  /** Set when AccountConnection popup lands on /shopify — show close shell only. */
  connectPopupQuery?: string | null
  billingQuery: string | null
  errorQuery: string | null
}

export function ShopifyChannelHome(props: Props) {
  const { host, connectedQuery, connectPopupQuery, billingQuery, errorQuery, idTokenQuery } = props
  const shop = props.shop || shopDomainFromHostParam(host) || ''
  const [status, setStatus] = useState<ChannelStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(false)
  const [flash, setFlash] = useState<{ tone: 'success' | 'critical' | 'info'; text: string } | null>(
    null
  )
  const [urlIdToken] = useState(idTokenQuery)
  const [lastSyncSummary, setLastSyncSummary] = useState<LastSyncSummary | null>(null)
  const [importingPublished, setImportingPublished] = useState(false)
  const clientReconcileAttempts = useRef(0)
  const [connectPopupShell, setConnectPopupShell] = useState(false)

  const channelFetch = useCallback(
    async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)

      // Prefer App Bridge; fall back to URL id_token (Shopify often includes it on embed open).
      const shopifyToken = (await getShopifyIdToken(8000)) || urlIdToken
      if (shopifyToken) {
        headers.set('Authorization', `Bearer ${shopifyToken}`)
        headers.set('X-Shopify-Session-Token', shopifyToken)
      } else {
        // Leave Authorization unset so App Bridge's fetch interceptor can inject the ID token.
        try {
          const supabase = createClient()
          const {
            data: { session },
          } = await supabase.auth.getSession()
          if (session?.access_token) {
            headers.set('X-Offhrs-Authorization', `Bearer ${session.access_token}`)
          }
        } catch {
          // ignore
        }
      }

      return fetch(input, {
        ...init,
        credentials: 'include',
        headers,
      })
    },
    [urlIdToken]
  )

  /** Exchange Shopify ID token for sticky channel cookie (fixes Retry / Sync 401). */
  const ensureChannelSession = useCallback(async (): Promise<{
    ok: boolean
    reason?: string
    error?: string
  }> => {
    if (!shop) return { ok: false, reason: 'missing_shop' }
    // Give App Bridge more time on explicit Retry; URL token is an instant fallback.
    const token = (await getShopifyIdToken(10000)) || urlIdToken
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      // Prefer an explicit token; if missing, leave Authorization unset so App Bridge
      // can inject one (previous code returned false before fetch — Retry did nothing).
      if (token) {
        headers.Authorization = `Bearer ${token}`
        headers['X-Shopify-Session-Token'] = token
      }
      const res = await fetch('/api/shopify/channel/session', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ shop, host: host || undefined }),
      })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { reason?: string; error?: string }
        console.warn('[shopify] channel session bootstrap failed', data.reason ?? res.status)
        return {
          ok: false,
          reason: data.reason ?? `http_${res.status}`,
          error: data.error,
        }
      }
      return { ok: true }
    } catch {
      return { ok: false, reason: 'network' }
    }
  }, [shop, host, urlIdToken])

  const loadStatus = useCallback(
    async (opts?: {
      refreshBilling?: boolean
      bootstrapSession?: boolean
      showAuthErrors?: boolean
    }) => {
      if (!shop) {
        setLoading(false)
        return
      }
      setLoading(true)
      try {
        let boot: { ok: boolean; reason?: string; error?: string } | null = null
        if (opts?.bootstrapSession !== false) {
          boot = await ensureChannelSession()
        }
        const qs = new URLSearchParams({ shop })
        if (host) qs.set('host', host)
        if (opts?.refreshBilling) qs.set('refresh_billing', '1')
        const res = await channelFetch(`/api/shopify/channel/status?${qs.toString()}`)
        const data = (await res.json()) as ChannelStatus & { error?: string }
        if (!res.ok) {
          setStatus({ connected: false })
          setFlash({ tone: 'critical', text: data.error ?? 'Could not load channel status.' })
        } else {
          setStatus(data)
          if (data.auto_reconcile?.attempted) {
            const upserted = data.auto_reconcile.upserted ?? 0
            if (data.auto_reconcile.warning) {
              setLastSyncSummary({
                upserted,
                skipped: data.auto_reconcile.skipped ?? 0,
                warning: data.auto_reconcile.warning,
              })
              setFlash({ tone: 'info', text: data.auto_reconcile.warning })
            } else if (data.auto_reconcile.error) {
              setFlash({ tone: 'critical', text: data.auto_reconcile.error })
            } else if (upserted > 0) {
              setLastSyncSummary({
                upserted,
                skipped: data.auto_reconcile.skipped ?? 0,
              })
              setFlash({
                tone: 'success',
                text: `Synced ${upserted} session(s) from products published to offhrs.`,
              })
            }
          }
          if (data.connected && !data.session_matches) {
            const retryBoot = await ensureChannelSession()
            if (retryBoot.ok) {
              const res2 = await channelFetch(`/api/shopify/channel/status?${qs.toString()}`)
              if (res2.ok) {
                const data2 = (await res2.json()) as ChannelStatus
                setStatus(data2)
                if (data2.session_matches) return
              }
            }
            if (opts?.showAuthErrors) {
              const reason = retryBoot.reason || boot?.reason
              setFlash({
                tone: 'critical',
                text:
                  reason === 'invalid_token'
                    ? 'Shopify Admin token was rejected. Soft-refresh this page (Shopify Admin reload), then tap Retry again.'
                    : reason === 'missing_token'
                      ? 'Could not reach Shopify App Bridge. Soft-refresh this Sales channel page, wait 2 seconds, then tap Retry.'
                      : 'Still authorizing. Soft-refresh this page once, then tap Retry.',
              })
            }
          }
        }
      } catch {
        setFlash({ tone: 'critical', text: 'Network error loading channel status.' })
      } finally {
        setLoading(false)
      }
    },
    [shop, host, channelFetch, ensureChannelSession]
  )

  useEffect(() => {
    if (props.apiKey) {
      let meta = document.querySelector('meta[name="shopify-api-key"]')
      if (!meta) {
        meta = document.createElement('meta')
        meta.setAttribute('name', 'shopify-api-key')
        document.head.prepend(meta)
      }
      if (!meta.getAttribute('content')) {
        meta.setAttribute('content', props.apiKey)
      }
    }
    void loadStatus({ refreshBilling: true })
  }, [loadStatus, props.apiKey, billingQuery])

  useEffect(() => {
    async function applyPopupSession(data: ShopifyPopupConnectedMessage) {
      if (data.error) {
        setFlash({ tone: 'critical', text: decodeURIComponent(String(data.error)) })
        return
      }

      // For already-linked shops, Shopify ID token is enough — just refresh status.
      const shopifyToken = await getShopifyIdToken()
      if (shopifyToken) {
        await loadStatus()
        if (!data.access_token) {
          setFlash({ tone: 'success', text: 'Connected. You can sync now.' })
          return
        }
      }

      if (!data.access_token || !data.refresh_token) {
        await loadStatus()
        return
      }

      try {
        const supabase = createClient()
        const { error } = await supabase.auth.setSession({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
        })
        if (error) {
          setFlash({
            tone: 'critical',
            text: error.message || 'Could not apply offhrs session in Admin.',
          })
          return
        }
      } catch (e) {
        setFlash({
          tone: 'critical',
          text: e instanceof Error ? e.message : 'Could not apply offhrs session.',
        })
        return
      }

      await loadStatus()
      setFlash({ tone: 'success', text: 'offhrs account connected.' })
    }

    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return
      const data = event.data as ShopifyPopupConnectedMessage
      if (data?.type !== SHOPIFY_POPUP_CONNECTED_MESSAGE) return
      void applyPopupSession(data)
    }

    window.addEventListener('message', onMessage)

    let bc: BroadcastChannel | null = null
    try {
      bc = new BroadcastChannel(SHOPIFY_CONNECT_BROADCAST)
      bc.onmessage = (event) => {
        const data = event.data as ShopifyPopupConnectedMessage
        if (data?.type !== SHOPIFY_POPUP_CONNECTED_MESSAGE) return
        void applyPopupSession(data)
      }
    } catch {
      // ignore
    }

    return () => {
      window.removeEventListener('message', onMessage)
      bc?.close()
    }
  }, [loadStatus])

  useEffect(() => {
    if (connectedQuery === '1') {
      setFlash({ tone: 'success', text: 'offhrs account connected.' })
    } else if (billingQuery === 'active') {
      setFlash({
        tone: status?.billing_active ? 'success' : 'info',
        text: status?.billing_active
          ? 'Shopify Sync plan is active.'
          : 'Confirming Shopify Sync plan…',
      })
    } else if (billingQuery === 'declined') {
      setFlash({
        tone: 'critical',
        text: 'Sync charge was declined. You can request approval again.',
      })
    } else if (billingQuery === 'free') {
      setFlash({
        tone: 'info',
        text: 'No paid Sync plan active. Tap Start trial to subscribe to Shopify Sync.',
      })
    } else if (billingQuery) {
      setFlash({ tone: 'info', text: `Billing status: ${decodeURIComponent(billingQuery)}` })
    } else if (errorQuery) {
      setFlash({ tone: 'critical', text: decodeURIComponent(errorQuery) })
    }
  }, [connectedQuery, billingQuery, errorQuery, status?.billing_active])

  const accountName = status?.partner_business_name || status?.partner_email || 'offhrs partner'
  /** Shop row exists in offhrs. */
  const shopLinked = Boolean(status?.connected)
  /** Shopify Admin / sticky cookie can manage this shop. */
  const sessionReady = Boolean(status?.session_matches)
  const needsSignIn = shopLinked && !sessionReady
  const billingActive = Boolean(status?.billing_active)
  /** AccountConnection "connected" = shop is linked (not partner cookie). */
  const connected = shopLinked
  const publishedCount = status?.published_product_count ?? null
  const liveSessionCount = status?.synced_session_count ?? 0
  const publishedNotAvailable =
    billingActive && typeof publishedCount === 'number' && publishedCount > 0 && liveSessionCount === 0

  const bannerStatus = useMemo(() => {
    if (needsSignIn) {
      return {
        tone: 'warning' as const,
        title: 'Finishing authentication…',
        body: 'Your shop is linked. Tap Retry if actions are not available yet.',
      }
    }
    if (!shopLinked) {
      return {
        tone: 'warning' as const,
        title: 'Connect your offhrs account',
        body: 'Link an offhrs partner account to publish workshop products into the offhrs app. Guests discover you there and book on Shopify checkout.',
      }
    }
    if (!billingActive) {
      return {
        tone: 'info' as const,
        title: 'Start Shopify Sync',
        body: `Approve ${status?.plan_label ?? SHOPIFY_SYNC_PLAN_LABEL} (${PARTNER_TRIAL_LABEL}) on your Shopify bill to unlock listing sync.`,
      }
    }
    if (publishedNotAvailable) {
      return {
        tone: 'info' as const,
        title: importingPublished
          ? 'Importing published products…'
          : 'Published in Shopify — not available in offhrs yet',
        body: importingPublished
          ? 'Pulling workshops published to the offhrs channel into the app. This usually finishes in a few seconds.'
          : 'Products are on the offhrs channel but have no bookable sessions yet. We import automatically when you open this page; use Sync if dates were just fixed.',
      }
    }
    return {
      tone: 'success' as const,
      title: 'Channel ready',
      body: 'Publish workshop products to offhrs from Shopify Admin. They appear in the offhrs app automatically. Guests book on your Shopify checkout.',
    }
  }, [
    needsSignIn,
    shopLinked,
    billingActive,
    status?.plan_label,
    publishedNotAvailable,
    importingPublished,
  ])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const flaggedPopup = connectPopupQuery === '1' || isShopifyConnectPopupShell()
    if (!flaggedPopup) return
    setConnectPopupShell(true)
    let cancelled = false
    let timer: number | undefined
    void (async () => {
      await finishShopifyConnectPopup({ shop: shop || 'unknown' })
      if (cancelled) return
      timer = window.setInterval(() => {
        if (tryCloseConnectPopup() && timer) window.clearInterval(timer)
      }, 250)
      window.setTimeout(() => {
        if (timer) window.clearInterval(timer)
      }, 4000)
    })()
    return () => {
      cancelled = true
      if (timer) window.clearInterval(timer)
    }
  }, [shop, connectPopupQuery, connectedQuery])

  function openConnectPopup() {
    // Absolute offhrs.app URL — relative paths open under admin.shopify.com and cannot window.close().
    const bridge = `${offhrsAppOrigin()}/partners/shopify-connect?shop=${encodeURIComponent(shop)}${
      host ? `&host=${encodeURIComponent(host)}` : ''
    }`
    window.open(bridge, SHOPIFY_CONNECT_POPUP_NAME, 'width=640,height=720')
  }

  async function connectAccount() {
    openConnectPopup()
  }

  async function disconnectAccount() {
    setActionLoading(true)
    try {
      if (!sessionReady) {
        await ensureChannelSession()
      }
      const res = await channelFetch('/api/shopify/channel/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop }),
      })
      const data = (await res.json()) as { error?: string }
      if (!res.ok) {
        setFlash({ tone: 'critical', text: data.error ?? 'Disconnect failed.' })
      } else {
        setFlash({ tone: 'success', text: 'Disconnected from offhrs. Products will stop syncing.' })
        await loadStatus()
      }
    } finally {
      setActionLoading(false)
    }
  }

  async function startBilling() {
    setActionLoading(true)
    try {
      // Manual pricing: Billing API confirmation URL (do not use App Pricing pricing_plans —
      // that page 404s while the App Store listing is unpublished).
      const res = await channelFetch('/api/shopify/channel/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop, host }),
      })
      const data = (await res.json()) as {
        confirmationUrl?: string
        error?: string
        alreadyActive?: boolean
      }
      if (res.status === 401) {
        setFlash({
          tone: 'info',
          text: 'Could not authorize with Shopify yet. Tap Retry, then Start trial again.',
        })
        await loadStatus()
        return
      }
      if (data.alreadyActive) {
        setFlash({ tone: 'success', text: 'Shopify Sync plan is already active.' })
        await loadStatus({ refreshBilling: true, bootstrapSession: false })
        return
      }
      if (!res.ok || !data.confirmationUrl) {
        setFlash({ tone: 'critical', text: data.error ?? 'Could not start billing.' })
        return
      }
      window.top!.location.href = data.confirmationUrl
    } finally {
      setActionLoading(false)
    }
  }

  async function updateAppPermissions() {
    setActionLoading(true)
    try {
      const res = await channelFetch('/api/shopify/channel/reauth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop, host }),
      })
      const data = (await res.json()) as { authorizeUrl?: string; error?: string }
      if (!res.ok || !data.authorizeUrl) {
        setFlash({
          tone: 'critical',
          text: data.error ?? 'Could not start permission update.',
        })
        return
      }
      window.top!.location.href = data.authorizeUrl
    } finally {
      setActionLoading(false)
    }
  }

  async function syncPublished(opts?: { silent?: boolean }) {
    const silent = Boolean(opts?.silent)
    if (!silent) setActionLoading(true)
    setImportingPublished(true)
    try {
      await ensureChannelSession()
      let res = await channelFetch('/api/shopify/channel/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop }),
      })
      if (res.status === 401) {
        await ensureChannelSession()
        res = await channelFetch('/api/shopify/channel/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shop }),
        })
      }
      const data = (await res.json()) as {
        error?: string
        warning?: string
        upserted?: number
        skipped?: number
        skipped_no_datetime?: number
        needs_billing?: boolean
        needs_scope_update?: boolean
        published?: { upserted?: number; channel_product_ids?: number; skipped?: number }
      }
      if (!res.ok) {
        if (res.status === 401) {
          if (!silent) {
            setFlash({
              tone: 'critical',
              text: 'Could not authorize with Shopify Admin. Soft-refresh this page, then try again.',
            })
          }
          await loadStatus()
          return
        }
        if (res.status === 402 || data.needs_billing) {
          if (!silent) {
            setFlash({
              tone: 'info',
              text: 'Approve Shopify Sync billing first — click Start trial.',
            })
          }
          await loadStatus()
          return
        }
        if (!silent) setFlash({ tone: 'critical', text: data.error ?? 'Import failed.' })
        if (data.needs_scope_update) await loadStatus()
        return
      }
      const upserted = data.upserted ?? data.published?.upserted ?? 0
      const skipped = data.skipped_no_datetime ?? data.skipped ?? data.published?.skipped ?? 0
      setLastSyncSummary({
        upserted,
        skipped,
        warning: data.warning,
      })
      if (data.warning) {
        setFlash({ tone: 'info', text: data.warning })
      } else if (!silent || upserted > 0) {
        setFlash({
          tone: 'success',
          text:
            upserted > 0
              ? `Synced ${upserted} session(s) from products published to offhrs${
                  skipped > 0 ? ` (${skipped} skipped — usually missing date/time)` : ''
                }.`
              : 'Sync finished but no new sessions were written. Try Sync again, or check product dates.',
        })
      }
      await loadStatus({ bootstrapSession: false })
    } finally {
      setImportingPublished(false)
      if (!silent) setActionLoading(false)
    }
  }

  // If a publish→available gap remains after status auto-import, retry a few times (e.g. date just fixed).
  useEffect(() => {
    if (!publishedNotAvailable || loading || actionLoading || importingPublished) return
    if (clientReconcileAttempts.current >= 3) return
    const timer = window.setTimeout(() => {
      clientReconcileAttempts.current += 1
      void syncPublished({ silent: true })
    }, clientReconcileAttempts.current === 0 ? 2_000 : 20_000)
    return () => window.clearTimeout(timer)
    // syncPublished closes over latest status/shop; intentional re-run when gap persists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publishedNotAvailable, loading, actionLoading, importingPublished])

  useEffect(() => {
    if (liveSessionCount > 0) clientReconcileAttempts.current = 0
  }, [liveSessionCount])

  if (!shop) {
    return (
      <AppProvider i18n={enTranslations}>
        <Page title="offhrs">
          <Banner tone="critical" title="Missing shop">
            <p>Open this app from Shopify Admin → Sales channels → offhrs.</p>
          </Banner>
        </Page>
      </AppProvider>
    )
  }

  // Duplicate connect window (often Admin chrome) — never render full channel UI here.
  if (
    connectPopupShell ||
    connectPopupQuery === '1' ||
    (typeof window !== 'undefined' && isShopifyConnectPopupShell())
  ) {
    return (
      <AppProvider i18n={enTranslations}>
        <Page title="offhrs">
          <BlockStack gap="400">
            <Banner tone="success" title="Connected">
              <p>
                Your Shopify Admin tab has the connection. Close this window to continue (browsers
                block auto-close for some Admin windows).
              </p>
            </Banner>
            <Button variant="primary" onClick={() => tryCloseConnectPopup()}>
              Close this window
            </Button>
            <Text as="p" tone="subdued" variant="bodySm">
              If the button does nothing, use the browser tab × — the Sales channels → offhrs tab
              behind this one is ready.
            </Text>
          </BlockStack>
        </Page>
      </AppProvider>
    )
  }

  return (
    <AppProvider i18n={enTranslations}>
      <Page
        title="offhrs"
        subtitle="Local workshop discovery — guests book on Shopify checkout"
        primaryAction={
          billingActive
            ? {
                content: 'View listings on offhrs',
                url: 'https://offhrs.app',
                external: true,
              }
            : undefined
        }
      >
        <BlockStack gap="400">
          {flash ? (
            <Banner
              tone={flash.tone}
              title={flash.text}
              onDismiss={() => setFlash(null)}
            />
          ) : null}

          {status?.needs_scope_update ? (
            <Banner
              tone="warning"
              title="Update app permissions"
              action={{
                content: 'Approve new scopes',
                onAction: () => {
                  if (!actionLoading) void updateAppPermissions()
                },
              }}
            >
              <p>
                Cart checkout attribution needs the Storefront scope
                (unauthenticated_read_product_listings). Shopify does not always prompt
                automatically — tap Approve new scopes, then Sync again.
              </p>
            </Banner>
          ) : null}

          {needsSignIn ? (
            <Banner
              tone="info"
              title="Authorizing Shopify Admin…"
              action={{
                content: loading || actionLoading ? 'Authorizing…' : 'Retry',
                onAction: () => {
                  if (actionLoading || loading) return
                  setActionLoading(true)
                  void loadStatus({ bootstrapSession: true, showAuthErrors: true }).finally(() =>
                    setActionLoading(false)
                  )
                },
              }}
            >
              <p>
                Your shop is linked. Tap Retry once to finish Admin authorization so Sync can run.
                Disconnect stays available in the account section.
              </p>
            </Banner>
          ) : (
            <Banner tone={bannerStatus.tone} title={bannerStatus.title}>
              <p>{bannerStatus.body}</p>
            </Banner>
          )}

          <Banner tone="info" title="Canada / CAD channel">
            <p>
              offhrs Sync is built for Canada (CAD) with Online Store parity. Channel connection
              needs a Canada market on the shop. Studio address and map pin come from your offhrs
              partner profile.
            </p>
          </Banner>

          <Layout>
            <Layout.AnnotatedSection
              id="account"
              title="Account"
              description="Connect the offhrs partner account for this shop. Disconnect anytime without contacting support."
            >
              <BlockStack gap="300">
              <AccountConnection
                title="offhrs"
                accountName={shopLinked ? accountName : undefined}
                connected={connected}
                details={
                  shopLinked
                    ? status?.shop_domain
                      ? `Shop: ${status.shop_domain}`
                      : shop
                    : 'Not connected'
                }
                termsOfService={
                  <Text as="p" variant="bodyMd">
                    By connecting, you agree to the offhrs{' '}
                    <Link url="https://offhrs.app/terms" target="_blank">
                      Terms
                    </Link>{' '}
                    and{' '}
                    <Link url="https://offhrs.app/privacy" target="_blank">
                      Privacy Policy
                    </Link>
                    . {SHOPIFY_SYNC_COMMISSION_SENTENCE} Canada/CAD stores with an Online Store
                    market are supported.
                  </Text>
                }
                action={{
                  content: shopLinked ? 'Disconnect' : 'Connect offhrs account',
                  onAction: () => {
                    if (actionLoading || loading) return
                    if (shopLinked) void disconnectAccount()
                    else void connectAccount()
                  },
                }}
              />
              <Text as="p" variant="bodyMd">
                <Link url="https://offhrs.app/terms" target="_blank">
                  Terms
                </Link>
                {' and '}
                <Link url="https://offhrs.app/privacy" target="_blank">
                  Privacy Policy
                </Link>
                {' open in a new window. '}
                {SHOPIFY_SYNC_COMMISSION_SENTENCE}
              </Text>
              </BlockStack>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection
              id="plan"
              title="Shopify Sync plan"
              description="Single paid plan, billed on your Shopify invoice. Approve once to import workshops. Cancel anytime with Disconnect — no support ticket or reinstall."
            >
              <Card>
                <BlockStack gap="300">
                  <Text as="p" variant="bodyMd">
                    {SHOPIFY_SYNC_COMMISSION_SENTENCE}
                  </Text>
                  <Text as="p" variant="bodyMd">
                    {billingActive
                      ? status?.billing_comped
                        ? 'Plan active (comped).'
                        : `Plan active · ${liveSessionCount} session${
                            liveSessionCount === 1 ? '' : 's'
                          } available in offhrs.`
                      : `Not subscribed. ${status?.plan_label ?? SHOPIFY_SYNC_PLAN_LABEL} · ${PARTNER_TRIAL_LABEL}.`}
                  </Text>
                  {shopLinked && !billingActive ? (
                    <InlineStack gap="200">
                      <Button variant="primary" loading={actionLoading} onClick={() => void startBilling()}>
                        {status?.billing_status === 'declined'
                          ? 'Request approval again'
                          : 'Start trial'}
                      </Button>
                    </InlineStack>
                  ) : null}
                  {shopLinked && billingActive ? (
                    <BlockStack gap="200">
                      <InlineStack gap="200" wrap>
                        {status?.pricing_plans_url ? (
                          <Button url={status.pricing_plans_url} target="_top">
                            Manage billing
                          </Button>
                        ) : null}
                        {status?.bills_url ? (
                          <Button url={status.bills_url} target="_blank">
                            Application charge history
                          </Button>
                        ) : null}
                      </InlineStack>
                      <Text as="p" variant="bodySm" tone="subdued">
                        Shopify Sync is the only plan. To cancel, use Disconnect above — charges also
                        appear under Settings → Bills. No need to contact support or reinstall.
                      </Text>
                    </BlockStack>
                  ) : null}
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            {shopLinked ? (
              <Layout.AnnotatedSection
                id="publishing"
                title="Publishing"
                description="Publish workshop products to the offhrs sales channel in Shopify Admin. They import into the offhrs app automatically."
              >
                <Card>
                  <BlockStack gap="300">
                    <Text as="p" variant="bodyMd">
                      {typeof publishedCount === 'number'
                        ? `${publishedCount} product${
                            publishedCount === 1 ? '' : 's'
                          } published to the offhrs channel in Shopify`
                        : 'Shopify product count is unavailable. Open products to confirm what is published to offhrs.'}
                    </Text>
                    <Text as="p" variant="bodyMd">
                      {liveSessionCount} session
                      {liveSessionCount === 1 ? '' : 's'} available in the offhrs app
                      {status?.channel_connected ? '' : ' · channel connection pending'}
                      {status?.last_synced_at
                        ? ` · last sync ${new Date(status.last_synced_at).toLocaleString('en-CA', { timeZone: 'America/Toronto' })}`
                        : ''}
                    </Text>
                    {publishedNotAvailable ? (
                      <Banner
                        tone="info"
                        title={
                          importingPublished
                            ? 'Importing published products…'
                            : 'Not available in offhrs yet'
                        }
                      >
                        <p>
                          {importingPublished
                            ? 'Pulling published workshops into bookable sessions.'
                            : 'Published in Shopify but no bookable sessions yet — usually missing session date/time on the variant. Fix the date, return here, or tap Sync published products.'}
                        </p>
                      </Banner>
                    ) : null}
                    <InlineStack gap="200" wrap>
                      {status?.products_admin_url ? (
                        <Button url={status.products_admin_url} target="_blank">
                          Open products
                        </Button>
                      ) : null}
                      {status?.bulk_publications_url ? (
                        <Button url={status.bulk_publications_url} target="_blank">
                          Bulk editor (publications)
                        </Button>
                      ) : null}
                      {billingActive ? (
                        <Button
                          loading={actionLoading || importingPublished}
                          onClick={() => void syncPublished()}
                        >
                          Sync published products
                        </Button>
                      ) : null}
                    </InlineStack>
                    {billingActive ? null : (
                      <Text as="p" variant="bodySm">
                        Approve the Shopify Sync plan to sync published products into the offhrs app.
                      </Text>
                    )}
                    {lastSyncSummary ? (
                      <Text as="p" variant="bodySm">
                        Last Sync result: {lastSyncSummary.upserted} session(s) written
                        {lastSyncSummary.skipped > 0
                          ? `; ${lastSyncSummary.skipped} skipped (usually missing session date/time)`
                          : ''}
                        . Publishing problems also appear as product feedback in Shopify Admin.
                        {lastSyncSummary.warning ? ` ${lastSyncSummary.warning}` : ''}
                      </Text>
                    ) : null}
                    <Text as="p" tone="subdued" variant="bodySm">
                      Publish products to the offhrs channel in Admin. Add a parseable session date
                      (metafield Date / offhrs.starts_at or a Date option) so listings become available
                      automatically. Use Sync published products only if you just fixed dates. After guests
                      Book on Shopify, confirm the order attributes to offhrs in Admin analytics.
                    </Text>
                  </BlockStack>
                </Card>
              </Layout.AnnotatedSection>
            ) : null}

            <Layout.AnnotatedSection
              id="marketplace"
              title="Where listings appear"
              description="After products are available in offhrs, customers discover them in the app."
            >
              <Card>
                <BlockStack gap="200">
                  <Button url="https://offhrs.app" target="_blank">
                    Open offhrs
                  </Button>
                  <Text as="p" tone="subdued" variant="bodySm">
                    Studio address and map pin still come from your offhrs partner profile — not from
                    product fields.
                  </Text>
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>
          </Layout>
        </BlockStack>
      </Page>
    </AppProvider>
  )
}
