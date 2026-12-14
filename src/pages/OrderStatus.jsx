import React, { useState, useEffect } from 'react';
import { useSearchParams, Navigate, useNavigate } from 'react-router-dom';
import { useData } from '../context/DataContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';

import { formatINR, formatDateTime } from '../utils/format.js';
import { refundState } from '../orderFlow.js';
import { fetchBookMyDocketTrack, isBookMyDocketOrder } from '../utils/bookmydocket.js';
import { whatsappShareLink } from '../utils/whatsappShare.js';
import { firstImageForColor } from '../utils/colors.js';
const ORD_TIMELINE = [
  { status: 'placed', label: 'Order Placed', icon: '📋' },
  { status: 'confirmed', label: 'Confirmed', icon: '✅' },
  { status: 'packed', label: 'Packed', icon: '📦' },
  { status: 'shipped', label: 'Shipped', icon: '🚚' },
  { status: 'delivered', label: 'Delivered', icon: '🎉' },
];

// Friendly descriptions for each courier scan status.
const SCAN_MEANINGS = {
  'pickup': 'Parcel picked up from seller',
  'in transit': 'Parcel is on the move',
  'out for delivery': 'Parcel is out for delivery today — keep your phone nearby!',
  'delivered': 'Parcel delivered successfully',
  'undelivered': 'Delivery attempted — will try again',
  'manifested': 'Shipment booked, awaiting pickup',
};





export default function OrderStatus() {
  const { user } = useAuth();
  const { findOrder, canCancel, cancelOrder, postApi, products } = useData();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState(null);
  const [notFound, setNotFound] = useState(false);
  const [err, setErr] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [courierTrack, setCourierTrack] = useState(null);
  const [courierBusy, setCourierBusy] = useState(false);

  // Live courier tracking for shipped/delivered Delhivery parcels.
  const loadCourierTrack = async () => {
    const awb = order?.trackingNo;
    if (!awb) return;
    setCourierBusy(true);
    const t = await fetchBookMyDocketTrack(awb);
    setCourierTrack(t.ok ? t : t.configured === false ? { notConfigured: true } : { error: t.error });
    setCourierBusy(false);
  };

  useEffect(() => {
    setCourierTrack(null);
    if (!order || !order.trackingNo) return undefined;
    if (!isBookMyDocketOrder(order)) return undefined;
    if (!(order.status === 'shipped' || order.status === 'delivered')) return undefined;
    let cancelled = false;
    (async () => {
      const t = await fetchBookMyDocketTrack(order.trackingNo);
      if (cancelled) return;
      setCourierTrack(t.ok ? t : t.configured === false ? { notConfigured: true } : { error: t.error });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.status]);

  useEffect(() => {
    const q = params.get('order');
    if (q) {
      setQuery(q);
      const found = findOrder(q);
      setOrder(found || null);
      setNotFound(!found);
    }
  }, [params, findOrder]);

  if (!user) {
    return <Navigate to="/login" replace state={{ from: '/track' }} />;
  }

  const search = (e) => {
    e.preventDefault();
    const found = findOrder(query.trim());
    setOrder(found || null);
    setNotFound(!found);
  };

  const currentIndex = order
    ? ORD_TIMELINE.findIndex((t) => t.status === order.status)
    : -1;

  const eligible = order && canCancel(order);
  const latestStatus = order?.status || '';
  const isPacked = latestStatus === 'packed';
  const isShippedOrLater = latestStatus === 'shipped' || latestStatus === 'delivered';

  const onCancel = async (e) => {
    e.preventDefault();
    if (!eligible || cancelling) return;
    const latest = findOrder(order.id);
    const st = latest?.status || order.status;
    if (['packed', 'shipped', 'delivered', 'cancelled'].includes(st)) {
      setErr('This order can no longer be cancelled (current status: ' + st + ').');
      if (latest) setOrder(latest);
      return;
    }
    setCancelling(true);
    setErr('');
    try {
      const payRef = order?.payment?.ref ? String(order.payment.ref) : '';
      const isOnlinePayment =
        order?.payment?.gateway === 'Razorpay' && payRef.startsWith('pay_');
      let refundInfo = null;
      if (isOnlinePayment) {
        // Don't attempt a duplicate refund if Razorpay already confirmed one.
        if (refundState(order) === 'refunded') {
          refundInfo = {
            type: 'razorpay_refund',
            refundStatus: 'refunded',
            refundId: order.refundInfo.refundId || null,
            refundedAt: order.refundInfo.refundedAt || new Date().toISOString(),
            note: 'This order was already refunded.',
          };
          cancelOrder(order.id, refundInfo);
          navigate('/orders', { state: { cancelledOrder: order.id, refundInfo } });
          return;
        }
        let data = null;
        try {
          const res = await fetch('/api/razorpay?action=refund', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              orderId: order.id,
              paymentRef: payRef,
              amount: order.total,
            }),
          });
          data = await res.json().catch(() => ({}));
          if (!res.ok || !data.refunded) {
            throw new Error(data.error || data.message || 'Refund failed. Please contact support.');
          }
        } catch (refundErr) {
          const msg = String(refundErr?.message || '');
          // Razorpay reports "already refunded" when a previous attempt
          // (or the dashboard) already completed the refund. In that case
          // the order should be marked refunded, not failed.
          if (/already.*refund/i.test(msg) || /refund.*already/i.test(msg)) {
            refundInfo = {
              type: 'razorpay_refund',
              refundStatus: 'refunded',
              refundId: order.refundInfo?.refundId || null,
              refundedAt: new Date().toISOString(),
              note: 'This order was already refunded to the original payment method.',
            };
            cancelOrder(order.id, refundInfo);
            navigate('/orders', { state: { cancelledOrder: order.id, refundInfo } });
            return;
          }
          // The refund could not be processed, but the order is still cancelled.
          // Record a "failed" refund so the customer is told to contact support
          // and the admin can retry the refund from the order page.
          refundInfo = {
            type: 'razorpay_refund',
            refundStatus: 'failed',
            refundId: null,
            refundedAt: new Date().toISOString(),
            cancellationNote: msg || 'Refund could not be processed automatically.',
            note: 'Your order was cancelled, but the refund could not be processed automatically. Please contact support with your order ID so we can complete your refund.',
          };
          cancelOrder(order.id, refundInfo);
          navigate('/orders', { state: { cancelledOrder: order.id, refundInfo } });
          return;
        }
        const rzStatus = String(data.status || '').toLowerCase();
        const refundStatus = (rzStatus === 'processed' || rzStatus === 'refunded') ? 'refunded' : 'refunding';
        refundInfo = {
          type: 'razorpay_refund',
          refundStatus,
          refundId: data.refundId || null,
          gatewayStatus: data.status || null,
          refundedAt: new Date().toISOString(),
          note: refundStatus === 'refunded'
            ? 'Refund completed — the money has been credited back to your original payment method.'
            : 'Refund initiated — the money will be credited back to the same account or payment method you used for this order in 5-7 working days.',
        };
      } else {
        refundInfo = {
          type: 'no_payment_refund',
          refundStatus: 'none',
          refundedAt: new Date().toISOString(),
          note: 'No online payment was made for this order, so no refund was needed.',
        };
      }
      cancelOrder(order.id, refundInfo);
      // markOrderRefunded is intentionally NOT called here — cancelOrder above
      // already applied the cancelled status + refund record in one atomic
      // state update. Calling markOrderRefunded again would read stale orders
      // and reset the status back to un-cancelled.

      // ─────────────────────────────────────────────────────────────
      // Order cancelled: notify customer by email + WhatsApp
      // ─────────────────────────────────────────────────────────────
      const orderForNotify = {
        id: order.id,
        customerEmail: order.customerEmail || order.customer?.email,
        customerName: order.customer?.name,
        customerPhone: order.phone || order.customer?.phone,
        total: order.total,
        paymentMode: order.payment?.mode || order.paymentMode,
        payment: order.payment,
        orderDate: order.orderDate,
        items: order.items,
        refundInfo,
        refundId: refundInfo?.refundId || null,
      };

      // Track non-blocking notification failures so the user is told.
      const notifyFails = [];

      // Email: cancelled + refund info (fire-and-forget; skips if no RESEND_API_KEY).
      if (orderForNotify.customerEmail) {
        // 1) Cancelled email.
        const mailRes = await postApi('/api/send-order-mail', {
          type: 'cancelled',
          to: orderForNotify.customerEmail,
          order: orderForNotify,
        });
        const mailData = mailRes ? await mailRes.json().catch(() => ({})) : null;
        if (mailRes && mailRes.ok && !mailData?.skipped) {
          console.log('[mail] cancelled email sent:', order.id);
        } else {
          notifyFails.push('cancelled e-mail');
          console.warn('[mail] cancelled email not sent:', mailData?.error || mailData?.skipped || 'no response');
        }

        // 2) Refund email (only when a refund was actually initiated).
        if (refundInfo?.refundStatus && refundInfo.refundStatus !== 'none' && refundInfo.refundStatus !== 'failed') {
          const refundMailRes = await postApi('/api/send-order-mail', {
            type: 'refund',
            to: orderForNotify.customerEmail,
            order: orderForNotify,
          });
          const refundMailData = refundMailRes ? await refundMailRes.json().catch(() => ({})) : null;
          if (refundMailRes && refundMailRes.ok && !refundMailData?.skipped) {
            console.log('[mail] refund email sent:', order.id);
          } else {
            notifyFails.push('refund e-mail');
            console.warn('[mail] refund email not sent:', refundMailData?.error || refundMailData?.skipped || 'no response');
          }
        }
      }

      // WhatsApp: cancelled notification (only if customer opted in).
      if (order.whatsappOptIn && orderForNotify.customerPhone) {
        const waCancelRes = await postApi('/api/send-whatsapp', {
          type: 'cancelled',
          to: orderForNotify.customerPhone,
          order: orderForNotify,
        });
        const waCancelData = waCancelRes ? await waCancelRes.json().catch(() => ({})) : null;
        if (!waCancelRes || !waCancelRes.ok || waCancelData?.skipped) {
          notifyFails.push('cancelled WhatsApp');
          console.warn('[whatsapp] cancelled message not sent:', waCancelData?.error || 'no response');
        } else {
          console.log('[whatsapp] cancelled message sent:', order.id);
        }
      }

      // WhatsApp: refund details (existing behavior for online payments).
      if (order.whatsappOptIn && orderForNotify.customerPhone) {
        const waRes = await postApi('/api/send-whatsapp', {
          type: 'refund',
          to: orderForNotify.customerPhone,
          order: orderForNotify,
        });
        const waData = waRes ? await waRes.json().catch(() => ({})) : null;
        if (!waRes || !waRes.ok || waData?.skipped) {
          notifyFails.push('refund WhatsApp');
          console.warn('[whatsapp] refund message not sent:', waData?.error || 'no response');
        } else {
          console.log('[whatsapp] refund message sent:', order.id);
        }
      }

      if (notifyFails.length > 0) {
        setErr((prev) => (prev ? prev + ' ' : '') + 'Order cancelled, but ' + notifyFails.join(', ') + ' could not be sent.');
      }

      navigate('/orders', { state: { cancelledOrder: order.id, refundInfo } });
    } catch (ex) {
      setErr(ex.message || 'Could not cancel this order.');
      setCancelling(false);
    }
  };

  const ownsOrder =
    order &&
    (order.userId === user.id ||
      (order.customerEmail &&
        order.customerEmail.toLowerCase() === user.email.toLowerCase()));

  return (
    <main className="page track">
      <div className="page-head">
        <h1>Track Your Order</h1>
        <p>Enter your order ID to see its live status.</p>
      </div>

      <form onSubmit={search} className="track-form">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="e.g. ORD-K8X2F9ABC1"
          className="search-input"
        />
        <button className="btn btn-gold">Track order</button>
      </form>

      {notFound && <p className="error center">No order found with that ID. Please check and try again.</p>}

      {order && (
        <div className="track-result card-box">
          <div className="track-head">
            <div>
              <h2>Order {order.id}</h2>
              <p className="muted">Placed on {formatDateTime(order.orderDate)}</p>
            </div>
            <span className={`status-badge ${order.status}`}>{order.status.toUpperCase()}</span>
          </div>

          <div className="timeline">
            {ORD_TIMELINE.map((t, i) => {
              const done = i <= currentIndex;
              const isCurrent = i === currentIndex;
              return (
                <div className={`tl-step ${done ? 'done' : ''} ${isCurrent ? 'current' : ''}`} key={t.status}>
                  <div className="tl-dot">{done ? '✓' : i + 1}</div>
                  <div>
                    <strong>{t.label}</strong>
                    {isCurrent && <span className="tl-now">Current status</span>}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Shipping details — visible for packed / shipped / delivered */}
          {['packed', 'shipped', 'delivered'].includes(order.status) && (
            <div className="shipping-details">
              <h4>🚚 Shipping details</h4>
              <div className="shipping-address">
                <div className="name">{order.customer?.name}</div>
                <div>{order.shipping?.address}</div>
                <div>{order.shipping?.city}, {order.shipping?.state} {order.shipping?.pincode}</div>
              </div>
              <div className="shipping-meta">
                <span>📦 {order.items?.length} item{(order.items?.length || 0) > 1 ? 's' : ''}</span>
                <span>💳 {order.payment?.mode === 'cod' ? 'Cash on Delivery' : order.payment?.mode?.toUpperCase() || '—'}</span>
                <span>📋 {formatINR(order.total)}</span>
              </div>
              {order.status === 'packed' && (
                <div className="packed-ready">
                  Your order has been packed and will be shipped soon — you'll get a tracking number once it's dispatched.
                </div>
              )}
              {order.status === 'shipped' && !order.trackingNo && (
                <div className="shipping-next">
                  📦 Order shipped — tracking number will appear shortly.
                </div>
              )}
              {order.status === 'delivered' && (
                <div className="packed-ready">
                  🎉 Your order has been delivered. Thank you for shopping with us!
                </div>
              )}
            </div>
          )}

          {order.status === 'shipped' || order.status === 'delivered' ? (
            <div className="card-box inner" style={{ marginTop: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <h3 style={{ margin: 0 }}>Courier tracking</h3>
                {order.trackingNo && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={loadCourierTrack}
                    disabled={courierBusy}
                  >
                    {courierBusy ? 'Checking…' : '⟳ Refresh'}
                  </button>
                )}
              </div>
              {order.trackingNo ? (
                <p className="muted" style={{ margin: '6px 0' }}>
                  📦 {order.courier || 'Courier'} · <strong>{order.trackingNo}</strong>
                  {order.delhivery?.expectedDelivery ? ` · Expected by ${formatDateTime(order.delhivery.expectedDelivery)}` : ''}
                </p>
              ) : (
                <p className="muted" style={{ margin: '6px 0' }}>
                  A courier tracking number will appear here once your parcel is handed over to the courier.
                </p>
              )}
              {courierTrack?.notConfigured && (
                <p className="muted small">
                  Live courier updates are coming soon. Meanwhile, your order status above is kept up to date by our team.
                </p>
              )}
              {courierTrack?.error && !courierTrack?.notConfigured && (
                <p className="muted small">Could not load live courier updates right now. Please refresh later.</p>
              )}
              {courierTrack?.ok && (
                <>
                  <p className="small" style={{ margin: '6px 0' }}>
                    Current: <strong>{courierTrack.status}</strong>
                  </p>
                  <ul className="audit-list">
                    {courierTrack.scans.map((sc, i) => {
                      const meaning = SCAN_MEANINGS[String(sc.status || '').toLowerCase().trim()] || '';
                      return (
                        <li key={i} style={{ fontWeight: i === 0 ? 700 : 400 }}>
                          <strong>{sc.status}</strong>
                          {meaning ? ` — ${meaning}` : ''}
                          {sc.location ? ` · ${sc.location}` : ''}
                          {sc.time ? <span className="muted"> · {formatDateTime(sc.time)}</span> : null}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          ) : null}

          <div className="track-meta">
            <div className="card-box inner">
              <h3>Items</h3>
              <ul className="sum-items">
                {order.items.map((it, idx) => {
                  const prod = Array.isArray(products) ? products.find((p) => p.id === it.id) : null;
                  const thumb = it.image || (prod ? firstImageForColor(prod, it.colorName || it.color) : '');
                  return (
                  <li key={it.id || idx} style={{ alignItems: 'center' }}>
                    {thumb ? (
                      <img
                        src={thumb}
                        alt={it.name || 'Product'}
                        style={{ width: 42, height: 42, objectFit: 'cover', borderRadius: 6, flexShrink: 0 }}
                      />
                    ) : null}
                    <span style={{ flex: 1 }}>
                      {it.name}{(it.colorName || it.color) ? ` (${it.colorName || it.color})` : ''}{it.size ? ` (Size ${it.size})` : ''} × {it.qty}
                    </span>
                    <span>{formatINR(it.price * it.qty)}</span>
                  </li>
                  );
                })}
              </ul>
              <div className="sum-lines">
                <div><span>Total</span><span>{formatINR(order.total)}</span></div>
              </div>
            </div>
             <div className="card-box inner">
               <h3>Payment</h3>
               <p><strong>{order.payment?.mode}</strong></p>
               {order.payment?.gateway && <p className="muted tiny">{order.payment.gateway}</p>}
               {order.payment?.ref && <p className="muted tiny">Ref: {order.payment.ref}</p>}
               <div className="sum-lines" style={{ marginTop: 8 }}>
                 <div><span>Subtotal</span><span>{formatINR(order.subtotal)}</span></div>
                 <div><span>Shipping</span><span>{order.shippingFee > 0 ? formatINR(order.shippingFee) : 'FREE'}</span></div>
                 <div><span>Total</span><span>{formatINR(order.total)}</span></div>
               </div>
             </div>

            {/* ── Shipping details ── */}
            <div className="card-box inner">
              <h3>🚚 Shipping details</h3>
              <p style={{ fontWeight: 600 }}>{order.customer?.name}</p>
              <p>
                {order.shipping?.address}<br />
                {order.shipping?.city}, {order.shipping?.state} — {order.shipping?.pincode}
              </p>
              <p className="muted">📞 {order.customer?.phone}</p>
              {order.trackingNo ? (
                <div className="ship-track">
                  <div className="ship-track-row">
                    <span className="muted tiny">Courier</span>
                    <strong>{order.courier || 'BookMyDocket'}</strong>
                  </div>
                  <div className="ship-track-row">
                    <span className="muted tiny">Tracking number</span>
                    <strong className="track-no">{order.trackingNo}</strong>
                  </div>
                   {order.delhivery?.expectedDelivery && (
                     <div className="ship-track-row">
                       <span className="muted tiny">Expected delivery</span>
                       <strong>{order.delhivery.expectedDelivery}</strong>
                     </div>
                   )}
                 </div>
              ) : (
                <p className="muted tiny">Tracking number will be added once the order is shipped.</p>
              )}
           </div>
           </div>

           {order.status === 'refunded' ? (
            <div className="cancel-box cant">
              <h3>Order Amount Refunded</h3>
              <p><strong>Refund status:</strong> <span className="refund-state refunded">Amount Refunded</span></p>
              <p>The refund has been completed and the amount has been credited back to your original payment method.</p>
              {order.refundInfo?.refundId && <p className="muted tiny">Refund ID: {order.refundInfo.refundId}</p>}
              {order.refundInfo?.note && <p className="muted tiny">{order.refundInfo.note}</p>}
            </div>
          ) : order.status === 'cancelled' ? (
            <div className="cancel-box cant">
              <h3>Order Cancelled</h3>
              {refundState(order) === 'refunding' && (
                <>
                  <p><strong>Refund status:</strong> <span className="refund-state refunding">Refunding in process</span></p>
                  <p>We have initiated your refund to the original payment method. It will be credited back to the same account or card in 5-7 working days.</p>
                  {order.refundInfo.refundId && <p className="muted tiny">Refund ID: {order.refundInfo.refundId}</p>}
                </>
              )}
              {refundState(order) === 'refunded' && (
                <>
                  <p><strong>Refund status:</strong> <span className="refund-state refunded">Refunded</span></p>
                  <p>Your refund has been completed and the amount has been credited back to your original payment method.</p>
                  {order.refundInfo.refundId && <p className="muted tiny">Refund ID: {order.refundInfo.refundId}</p>}
                </>
              )}
              {order.refundInfo?.refundStatus === 'failed' && (
                <>
                  <p><strong>Refund status:</strong> <span className="refund-state failed">Refund could not be processed</span></p>
                  <p>{order.refundInfo.note || 'Please contact support with your order ID so we can complete your refund.'}</p>
                </>
              )}
              {(!order.refundInfo || order.refundInfo.refundStatus === 'none') && (
                <p>{order.refundInfo?.note || 'No online payment was made for this order, so no refund was needed.'}</p>
              )}
            </div>
          ) : isPacked ? (
            <div className="cancel-box cant">
              <h3>Cannot Cancel - Order Packed</h3>
              <p className="cancel-explain">
                This order has been packed and is being prepared for shipment. Cancellation is not available once the order is packed.
              </p>
            </div>
          ) : isShippedOrLater ? (
            <div className="cancel-box cant">
              <h3>Cannot Cancel - Order Shipped</h3>
              <p className="cancel-explain">
                This order has already been shipped. Cancellation is not available for shipped orders.
              </p>
            </div>
          ) : ownsOrder && eligible ? (
            <div className="cancel-box">
              <h3>Cancel this order</h3>
              <div className="cancel-row">
                <div>
                  <p className="muted tiny">You can cancel this order before it is packed.</p>
                </div>
                <button
                  className="btn btn-block cancel-btn"
                  onClick={onCancel}
                  disabled={cancelling}
                >
                  {cancelling ? 'Cancelling...' : `Cancel order - ${formatINR(order.total)}`}
                </button>
              </div>
              {err && <p className="error" style={{ marginTop: 8 }}>{err}</p>}
              <p className="cancel-explain">
                If you cancel, the order will be cancelled and any online payment will be refunded to the original payment method.
              </p>
            </div>
          ) : (
            <div className="cancel-box cant">
              <h3>Cancellation Not Available</h3>
              <p className="cancel-explain">
                You can only cancel orders that are in Placed or Confirmed status and belong to your account.
              </p>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
