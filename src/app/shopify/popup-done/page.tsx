'use client'

import { Suspense, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { finishShopifyConnectPopup } from '@/lib/shopify/finish-popup'

function PopupDoneInner() {
  const searchParams = useSearchParams()
  const shop = searchParams.get('shop') ?? ''
  const err = searchParams.get('shopify_error')
  const [status, setStatus] = useState<'closing' | 'stuck'>('closing')

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | undefined
    let stuckTimer: number | undefined

    async function finish() {
      const result = await finishShopifyConnectPopup({
        shop,
        error: err,
      })
      if (cancelled) return
      if (result.closed) return

      // Keep trying briefly — never navigate into the full channel home inside the popup.
      let attempts = 0
      retryTimer = window.setInterval(() => {
        attempts += 1
        try {
          window.close()
        } catch {
          // ignore
        }
        if (window.closed || attempts >= 10) {
          if (retryTimer) window.clearInterval(retryTimer)
        }
      }, 200)

      stuckTimer = window.setTimeout(() => {
        if (!cancelled && !window.closed) setStatus('stuck')
      }, 800)
    }

    void finish()
    return () => {
      cancelled = true
      if (retryTimer) window.clearInterval(retryTimer)
      if (stuckTimer) window.clearTimeout(stuckTimer)
    }
  }, [shop, err])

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
            If this window stays open, close it manually — your Shopify Admin tab has the
            connection.
          </p>
          <button
            type="button"
            onClick={() => {
              try {
                window.close()
              } catch {
                // ignore
              }
            }}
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
            Close window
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
