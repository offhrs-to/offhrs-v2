'use client'

import { Suspense, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { finishShopifyConnectPopup } from '@/lib/shopify/finish-popup'
import { exitShopifyConnectUi } from '@/lib/shopify/connect-popup-url'

function PopupDoneInner() {
  const searchParams = useSearchParams()
  const shop = searchParams.get('shop') ?? ''
  const host = searchParams.get('host') ?? ''
  const err = searchParams.get('shopify_error')
  const [status, setStatus] = useState<'closing' | 'stuck'>('closing')

  useEffect(() => {
    let cancelled = false
    let stuckTimer: number | undefined

    async function finish() {
      const result = await finishShopifyConnectPopup({
        shop,
        error: err,
      })
      if (cancelled) return
      if (result.closed) return

      // Real popup blocked, or this page loaded inside Admin app chrome — leave UI.
      stuckTimer = window.setTimeout(() => {
        if (cancelled || window.closed) return
        setStatus('stuck')
        // Auto-navigate away from Admin-hosted popup-done (close is impossible there).
        exitShopifyConnectUi({ shop, host, error: err })
      }, 600)
    }

    void finish()
    return () => {
      cancelled = true
      if (stuckTimer) window.clearTimeout(stuckTimer)
    }
  }, [shop, host, err])

  return (
    <div
      style={{
        fontFamily: 'system-ui, sans-serif',
        padding: 24,
        textAlign: 'center',
        maxWidth: 360,
        margin: '48px auto',
      }}
    >
      <p style={{ fontSize: 16, marginBottom: 8 }}>
        {err ? 'Connection failed.' : 'Connected. Closing this window…'}
      </p>
      {err ? (
        <p style={{ color: '#8a1f11', fontSize: 14 }}>{decodeURIComponent(err)}</p>
      ) : null}
      {status === 'stuck' ? (
        <div style={{ marginTop: 16 }}>
          <p style={{ fontSize: 14, color: '#6d7175' }}>
            If this stays open, continue below — your Shopify Admin tab has the connection.
          </p>
          <button
            type="button"
            onClick={() => exitShopifyConnectUi({ shop, host, error: err })}
            style={{
              marginTop: 12,
              padding: '10px 16px',
              borderRadius: 8,
              border: '1px solid #8c9196',
              background: '#fff',
              cursor: 'pointer',
              fontSize: 14,
            }}
          >
            Continue to offhrs
          </button>
        </div>
      ) : null}
    </div>
  )
}

export default function ShopifyPopupDonePage() {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>Finishing…</div>}>
      <PopupDoneInner />
    </Suspense>
  )
}
