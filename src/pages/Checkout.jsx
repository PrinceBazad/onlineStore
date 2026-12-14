import React, { useState, useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useCart } from '../context/CartContext.jsx';
import { useCartWeightGrams } from '../context/CartContext.jsx';
import { useData } from '../context/DataContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { getVariantStock } from '../utils/stock.js';
import { formatINR } from '../utils/format.js';
import { payWithRazorpay } from '../utils/razorpay.js';

// Razorpay only — live card/UPI payments.
const ALL_PAY_METHODS = [
  { id: 'upi', label: 'UPI', hint: 'GPay / PhonePe / Paytm / BHIM' },
  { id: 'card', label: 'Credit / Debit Card', hint: 'Visa, Mastercard, RuPay' },
];

export default function Checkout() {
  const { cart, subtotal, clearCart } = useCart();
  const { placeOrder, settings, products, validateCoupon, logPayment } = useData();
  const { user } = useAuth();
  const nav = useNavigate();
  const [params] = useSearchParams();

  // ── Buy Now ──────────────────────────────────────────────
  // A Buy Now purchase is stored in sessionStorage by the product page and
  // checked out in isolation: the regular cart is left untouched and the
  // summary shows only the Buy Now item. '?buy=now' activates it.
  const buyNowItem = useMemo(() => {
    if (params.get('buy') !== 'now') return null;
    try {
      const raw = sessionStorage.getItem('buynow_item');
      if (!raw) return null;
      const it = JSON.parse(raw);
      if (!it || !it.id || !Number.isFinite(Number(it.qty)) || Number(it.qty) < 1) return null;
      return {
        key: `buynow::${it.id}::${String(it.size || '').toUpperCase()}::${String(it.colorName || '').toUpperCase()}`,
        id: it.id,
        name: it.name || 'Product',
        price: Number(it.price) || 0,
        image: it.image || '',
        color: it.colorName || '',
        colorName: it.colorName || '',
        size: String(it.size || ''),
        weightGrams: Number(it.weightGrams) || 500,
        qty: Math.floor(Number(it.qty)),
      };
    } catch {
      return null;
    }
  }, [params]);
  // Effective checkout contents: Buy Now item alone, or the whole cart.
  const effCart = buyNowItem ? [buyNowItem] : cart;
  const effSubtotal = buyNowItem ? buyNowItem.price * buyNowItem.qty : subtotal;

  const [shipping, setShipping] = useState({
    name: user?.name || '',
    phone: user?.phone || '',
    email: user?.email || '',
    address: '',
    city: '',
    state: '',
    pincode: '',
  });
  const [method, setMethod] = useState('');
  const [paying, setPaying] = useState(false);
  const [placed, setPlaced] = useState(null);
  const [err, setErr] = useState('');
  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState(null); // coupon CODE string
  const [couponMsg, setCouponMsg] = useState('');
  const [whatsappOptIn, setWhatsappOptIn] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const cartWeightGrams = useCartWeightGrams();
  // Buy Now parcels quote their own weight (regular cart hook reads the cart).
  const buyWeightGrams = buyNowItem
    ? (Number(buyNowItem.weightGrams) > 0 ? Number(buyNowItem.weightGrams) : 500) * buyNowItem.qty
    : cartWeightGrams;
  const [liveShipping, setLiveShipping] = useState(null);
  const [liveShippingLoading, setLiveShippingLoading] = useState(false);
  const [liveShippingError, setLiveShippingError] = useState(null);
  // Pincode → city / district / state details (/api/pincode, free India Post data)
  const [pinLookup, setPinLookup] = useState({ status: 'idle' });
  // City/state filled by a lookup may be refreshed by a later lookup; as
  // soon as the customer types in those fields by hand, we stop touching them.
  const autoCity = React.useRef(false);
  const autoState = React.useRef(false);


  const shippingSource = settings.shippingSource || 'product';
  let shippingFee = 0;
  if (shippingSource === 'bookmydocket') {
    const fb = effCart.reduce((sum, c) => {
      const p = products.find((x) => x.id === c.id);
      const pu = p && typeof p.shippingCost === 'number' ? p.shippingCost : 99;
      return sum + pu * c.qty;
    }, 0);
    shippingFee = liveShipping && liveShipping.serviceable && Number.isFinite(liveShipping.shippingCost)
      ? Math.max(0, liveShipping.shippingCost) : fb;
  } else {
    shippingFee = effCart.reduce((sum, c) => {
      const p = products.find((x) => x.id === c.id);
      const pu = p && typeof p.shippingCost === 'number' ? p.shippingCost : 99;
      return sum + pu * c.qty;
    }, 0);
  }

  // Discount is re-derived on every render so it stays correct if the
  // cart changes after a coupon is applied.
  const couponRes = appliedCoupon ? validateCoupon(appliedCoupon, effSubtotal) : null;
  const discount = couponRes?.ok ? couponRes.discount : 0;
  const total = Math.max(0, effSubtotal + shippingFee - discount);

  // If the coupon stops qualifying (e.g. qty dropped below min order), drop it.
  React.useEffect(() => {
    if (appliedCoupon && couponRes && !couponRes.ok) {
      setAppliedCoupon(null);
      setCouponMsg(couponRes.error + ' Coupon removed.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedCoupon, effSubtotal]);

  // ── Live Delhivery serviceability + shipping cost ───────────
  // Runs whenever the pincode or the cart weight changes (debounced).
  // When the store ships via Delhivery this replaces the flat per-product
  // fee with the courier's real rate for the parcel weight. Any failure
  // falls back silently to the per-product fee, so the API can never
  // block checkout.
  React.useEffect(() => {
    if (shippingSource !== 'bookmydocket') {
      setLiveShipping(null);
      setLiveShippingError(null);
      setLiveShippingLoading(false);
      return undefined;
    }
    const pin = String(shipping.pincode || '').trim();
    if (!/^\d{6}$/.test(pin)) {
      setLiveShipping(null);
      setLiveShippingError(null);
      setLiveShippingLoading(false);
      return undefined;
    }

    const ctrl = new AbortController();
    setLiveShippingLoading(true);
    setLiveShippingError(null);

    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/bookmydocket/rate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
            pincode: pin,
            weightGrams: buyWeightGrams > 0 ? buyWeightGrams : 500,
            paymentMode: String(method || '').toLowerCase() === 'cod' ? 'cod' : 'prepaid',
            orderValue: effSubtotal,
            pickupPincode: settings.storePincode || pin,
          }),
          signal: ctrl.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (ctrl.signal.aborted) return;
        if (res.ok && data.ok) {
          setLiveShipping({
            serviceable: !!data.serviceable,
            shippingCost: Number.isFinite(data.shippingCost) ? data.shippingCost : null,
            expectedDelivery: data.expectedDelivery || null,
            via: data.via || 'BookMyDocket',
          });
          setLiveShippingError(null);
        } else {
          setLiveShipping(null);
          setLiveShippingError(data.error || 'Could not check delivery');
        }
      } catch (ex) {
        if (ex.name !== 'AbortError' && !ctrl.signal.aborted) {
          setLiveShipping(null);
          setLiveShippingError('Could not check delivery');
        }
      } finally {
        if (!ctrl.signal.aborted) setLiveShippingLoading(false);
      }
    }, 450);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    shipping.pincode,
    shipping.state,
    buyWeightGrams,
    shippingSource,
    method,
    effSubtotal,
  ]);

  // ── Pincode → city / district / state ───────────────────────
  // /api/pincode wraps the free Department of Posts lookup. It fills the
  // city + state the customer has not typed yet and shows which areas the
  // pincode covers. Every failure stays silent — typing the address by
  // hand must always keep working.
  const pinLookupDetails = (details, pin) => {
    const areas = (Array.isArray(details.areas) ? details.areas : []).filter(Boolean);
    const head = details.headArea || details.area || '';
    return {
      status: 'ok',
      pincode: pin,
      city: details.city || details.district || '',
      district: details.district || details.city || '',
      state: details.state || '',
      areas: head ? [head, ...areas.filter((a) => a !== head)] : areas,
      officeCount: Number(details.officeCount) || 0,
    };
  };

  const fillFromPinDetails = (details) => {
    if (!details || details.status !== 'ok') return;
    const fillCity = Boolean(details.city) && (autoCity.current || !shipping.city.trim());
    const fillState = Boolean(details.state) && (autoState.current || !shipping.state.trim());
    if (!fillCity && !fillState) return;
    if (fillCity) autoCity.current = true;
    if (fillState) autoState.current = true;
    setShipping((prev) => ({
      ...prev,
      city: fillCity ? details.city : prev.city,
      state: fillState ? details.state : prev.state,
    }));
  };

  const lookupPinDetails = async (pin) => {
    setPinLookup({ status: 'loading', pincode: pin });
    try {
      const res = await fetch(`/api/pincode?pin=${encodeURIComponent(pin)}`);
      const data = await res.json().catch(() => null);
      if (!data || data.ok !== true) {
        setPinLookup({ status: 'error', pincode: pin });
        return;
      }
      if (!data.found) {
        setPinLookup({ status: 'none', pincode: pin });
        return;
      }
      const details = pinLookupDetails(data, pin);
      setPinLookup(details);
      fillFromPinDetails(details);
    } catch {
      setPinLookup({ status: 'error', pincode: pin });
    }
  };

  // Look the pincode up shortly after the customer finishes typing it.
  React.useEffect(() => {
    const pin = String(shipping.pincode || '').trim();
    if (!/^\d{6}$/.test(pin)) {
      setPinLookup((prev) => (prev.status === 'idle' ? prev : { status: 'idle' }));
      return undefined;
    }
    const timer = setTimeout(() => { lookupPinDetails(pin); }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shipping.pincode]);


  const applyCoupon = () => {
    setCouponMsg('');
    const code = couponInput.trim();
    if (!code) return;
    const res = validateCoupon(code, effSubtotal);
    if (!res.ok) {
      setAppliedCoupon(null);
      setCouponMsg(res.error);
      return;
    }
    setAppliedCoupon(res.coupon.code);
    setCouponMsg(`✓ ${res.coupon.code} applied — you saved ${formatINR(res.discount)}!`);
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponInput('');
    setCouponMsg('');
  };

  // ── Pincode serviceability + delivery-date promise ──────────
  const pinCode = String(shipping.pincode || '').trim();
  const pinInfo = /^\d{6}$/.test(pinCode)
    ? (() => {
        // With BookMyDocket shipping the courier decides serviceability, so its
        // live answer wins over the static serviceablePincodes list. When the
        // API is unavailable nothing is set, so we fall back to the list and
        // never wrongly block a valid pincode.
        if (shippingSource === 'bookmydocket' && liveShipping) {
          if (liveShipping.serviceable) {
            return {
              state: 'ok',
              label: liveShipping.expectedDelivery
                ? `Expected delivery ${liveShipping.expectedDelivery}`
                : 'Delivery available to this pincode',
            };
          }
          return { state: 'no', label: `We don't deliver to pincode ${pinCode} yet` };
        }
        const pins = Array.isArray(settings.serviceablePincodes)
          ? settings.serviceablePincodes
          : [];
        if (pins.length === 0 || pins.includes(pinCode)) {
          const minD = Math.max(1, Number(settings.deliveryMinDays) || 4);
          const maxD = Math.max(minD, Number(settings.deliveryMaxDays) || 7);
          const fmt = (d) =>
            new Date(Date.now() + d * 86400000).toLocaleDateString('en-IN', {
              weekday: 'short',
              day: 'numeric',
              month: 'short',
            });
          return { state: 'ok', label: `Expected delivery ${fmt(minD)} – ${fmt(maxD)}` };
        }
        return { state: 'no', label: `We don't deliver to pincode ${pinCode} yet` };
      })()
    : { state: 'empty' };

  const availableMethods = ALL_PAY_METHODS.filter((m) =>
    effCart.every((c) => {
      const p = products.find((x) => x.id === c.id);
      const raw = p && Array.isArray(p.paymentMethods) ? p.paymentMethods : ['upi', 'card', 'cod'];
      // COD is no longer supported — ignore it in a product's accepted list.
      const accepted = raw.filter((x) => x !== 'cod');
      return accepted.includes(m.id);
    })
  );

  const gatewayConfigured = Boolean(settings.razorpayKeyId);
  const activeMethod = availableMethods.find((m) => m.id === method) ? method : (availableMethods[0]?.id || '');
  // Live Razorpay payments only - demo/auto payment modes were removed.
  const pmode = 'live';
  const canPay = gatewayConfigured;

  const payText = (p) => {
    if (p?.method === 'cod') return 'Cash on Delivery';
    if (p?.gateway === 'Demo') return 'Demo payment - no real money charged';
    if (p?.status === 'pending') return 'Online payment pending';
    return p ? 'Paid online via ' + (p.gateway || 'Razorpay') + (p.mode ? ' (' + p.mode + ')' : '') : '';
  };

  if (effCart.length === 0 && !placed) {
    return (
      <main className="page center">
        <p>Your cart is empty.</p>
        <Link to="/catalog" className="btn btn-dark">Browse products</Link>
      </main>
    );
  }

  if (placed) {
    return (
      <main className="page center">
        <div className="card-box">
          <div className="ok" style={{ fontSize: 48 }}>OK</div>
          <h2>Order placed successfully!</h2>
          <p><strong>Order ID:</strong> {placed.id}</p>
          <p><strong>Payment:</strong> {payText(placed.payment)}</p>
          <p><strong>Total paid:</strong> {formatINR(placed.total)}</p>
          {placed.syncFailed && (
            <p className="error">
              Your payment was received, but we could not sync this order to the store. Please contact support with this order ID and do not pay again.
            </p>
          )}
          <div className="pay-methods">
            <button className="btn btn-dark" onClick={() => nav('/')}>Continue shopping</button>
            <button className="btn btn-gold" onClick={() => nav('/track')}>Track order</button>
          </div>
        </div>
      </main>
    );
  }

  const setShip = (k) => (e) => setShipping({ ...shipping, [k]: e.target.value });

  const validate = () => {
    for (const k of ['name', 'phone', 'email', 'address', 'city', 'state', 'pincode']) {
      if (!shipping[k].trim()) return 'Please fill all shipping details.';
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(shipping.email.trim())) {
      return 'Enter a valid email address — we send your order updates there.';
    }
    if (!/^\d{6}$/.test(shipping.pincode)) return 'Enter a valid 6-digit pincode.';
    if (pinInfo.state === 'no') return `We don't deliver to pincode ${pinCode} yet. Please check another pincode.`;
    return '';
  };

  const submit = async (e) => {
    e.preventDefault();
    if (submitting) return; // double-click / replay guard
    setSubmitting(true);
    setErr('');
    try {
    const v = validate();
    if (v) return setErr(v);
    if (!user?.id) {
      return setErr('Please sign in before paying so your order can be saved to your account.');
    }

    // Hard stock guard: block the order when any checkout qty exceeds available stock.
    const stockIssue = effCart.find((c) => {
      const p = products.find((x) => x.id === c.id);
      if (!p) return false;
      const left = getVariantStock(p, c.colorName || c.color, c.size);
      return c.qty > left;
    });
    if (stockIssue) {
      const p = products.find((x) => x.id === stockIssue.id);
      const left = p ? getVariantStock(p, stockIssue.colorName || stockIssue.color, stockIssue.size) : 0;
      const variant = [stockIssue.colorName || stockIssue.color, stockIssue.size ? `Size ${stockIssue.size}` : ''].filter(Boolean).join(' · ');
      return setErr(
        `Only ${left} left in stock of "${stockIssue.name}"${variant ? ` (${variant})` : ''} (you have ${stockIssue.qty} in the cart). Please reduce the quantity or remove it.`
      );
    }

    const clientToken =
      Date.now().toString(36) + Math.random().toString(36).slice(2, 12).toUpperCase();
    const baseOrder = {
      clientToken,
      userId: user?.id || null,
      items: effCart,
      customer: { name: shipping.name, phone: shipping.phone, email: shipping.email },
      shipping: { address: shipping.address, city: shipping.city, state: shipping.state, pincode: shipping.pincode },
      phone: shipping.phone,
      whatsappOptIn,
      subtotal: effSubtotal, shippingFee,
      discount,
      couponCode: appliedCoupon || null,
      total,
    };


    // Live mode needs the Razorpay key — without it no payment is possible.
    if (pmode === 'live' && !gatewayConfigured) {
      setErr('Online payment is not available right now. Please try again later.');
      return;
    }

    setPaying(true);
    try {
      const response = await payWithRazorpay({
        key: settings.razorpayKeyId,
        amount: total,
        name: settings.storeName,
        mode: activeMethod === 'upi' ? 'UPI' : 'Card',
        prefill: { name: shipping.name, email: shipping.email, contact: shipping.phone },
      });
      const payment = {
        method: 'online',
        gateway: 'Razorpay',
        status: 'paid',
        mode: activeMethod === 'upi' ? 'UPI' : 'Card',
        ref: response.razorpay_payment_id,
      };
      const order = await placeOrder({ ...baseOrder, payment });
      let paymentLogFailed = false;
      try {
        await logPayment({
          userId: user.id,
          orderId: order.id,
          amount: total,
          method: 'online',
          gateway: 'Razorpay',
          mode: activeMethod === 'upi' ? 'UPI' : 'Card',
          status: 'paid',
          verified: Boolean(response && response._verified),
          ref: response?.razorpay_payment_id || '',
          rzOrderId: response?.razorpay_order_id || '',
          signaturePresent: Boolean(response && response.razorpay_signature),
        });
      } catch (logError) {
        console.error('[checkout] payment received but payment log sync failed:', logError?.message || logError);
        paymentLogFailed = true;
      }
      if (!buyNowItem) clearCart();
      else sessionStorage.removeItem('buynow_item');
      setPlaced({ ...order, syncFailed: order.syncFailed || paymentLogFailed });
    } catch (ex) {
      const msg = String(ex?.message || '');
      if (/cancel/i.test(msg)) {
        setErr('Payment was cancelled. Your order was not placed — please try again when you are ready to pay.');
      } else {
        setErr(msg || 'Payment could not be completed. Please try again.');
      }
    } finally {
      setPaying(false);
    }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="page checkout">
      <form id="checkout-form" onSubmit={submit} className="co-left">
        <section className="card-box">
          <h2>1. Shipping details</h2>
          <div className="grid2">
            <label>Full name<input value={shipping.name} onChange={setShip('name')} /></label>
            <label>Phone<input value={shipping.phone} onChange={setShip('phone')} /></label>
          </div>
          <label>Email
            <input
              type="email"
              value={shipping.email}
              onChange={setShip('email')}
              placeholder="you@example.com"
              autoComplete="email"
            />
          </label>
          <label>Address<input value={shipping.address} onChange={setShip('address')} placeholder="House no, street, area" /></label>
          <div className="grid3">
            <label>City
              <input
                value={shipping.city}
                onChange={(e) => { autoCity.current = false; setShip('city')(e); }}
              />
            </label>
            <label>State
              <input
                value={shipping.state}
                onChange={(e) => { autoState.current = false; setShip('state')(e); }}
              />
            </label>
            <div className="pin-field">
            <label htmlFor="co-pincode">Pincode</label>
            <div className="pin-input-wrap">
              <input
                id="co-pincode"
                value={shipping.pincode}
                inputMode="numeric"
                autoComplete="postal-code"
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, '').slice(0, 6);
                  setShip('pincode')({ target: { value: val } });
                }}
                maxLength={6}
                placeholder="Type 6-digit pincode"
                aria-label="Pincode"
              />

              {/* ── Live shipping info (moved inline with pincode status) ─────────────────────────── */}

              {pinLookup.status === 'loading' && shippingSource !== 'bookmydocket' && <span className="pin-msg muted">Looking up pincode…</span>}
              {pinLookup.status === 'ok' && shippingSource !== 'bookmydocket' && (
                <span className="pin-msg ok">
                  ✓ {pinLookup.district || pinLookup.city}
                  {pinLookup.state ? `, ${pinLookup.state}` : ''}
                  {pinLookup.areas.length > 0 && (
                    <span className="pin-areas">
                      {' '}· areas: {pinLookup.areas.slice(0, 3).join(', ')}
                      {pinLookup.areas.length > 3 ? ` +${pinLookup.areas.length - 3}` : ''}
                    </span>
                  )}
                </span>
              )}
              {pinLookup.status === 'none' && shippingSource !== 'bookmydocket' && (
                <span className="pin-msg error">✕ Pincode {pinLookup.pincode} was not found — please check it.</span>
              )}
              {pinLookup.status === 'error' && shippingSource !== 'bookmydocket' && (
                <span className="pin-msg muted">City/state could not be fetched — you can type them by hand.</span>
              )}

              {shippingSource === 'bookmydocket' && pinInfo.state !== 'empty' && (
                <>
                  <span className={`pin-msg ${pinInfo.state === 'ok' ? 'ok' : 'error'}`}>
                    {pinInfo.state === 'ok' ? '✓ Deliverable' : '✕ Not deliverable'}
                  </span>
                  {liveShipping && !liveShippingLoading && (
                    <span className="pin-msg ok">
                      Shipping <strong>₹{liveShipping.shippingCost ?? '—'}</strong>
                      {liveShipping.via ? ` <span className="tiny muted">· {liveShipping.via}</span>` : ''}
                    </span>
                  )}
                  {liveShipping && !liveShippingLoading && liveShipping.expectedDelivery && (
                    <span className="pin-msg ok tiny">Estimated delivery: {liveShipping.expectedDelivery}</span>
                  )}
                  {liveShippingLoading && <span className="pin-msg muted">Calculating shipping…</span>}
                  {liveShippingError && <span className="pin-msg error">Shipping: {liveShippingError}</span>}
                </>
              )}

              {shippingSource !== 'bookmydocket' && pinInfo.state === 'ok' && <span className="pin-msg ok">✓ {pinInfo.label}</span>}
              {shippingSource !== 'bookmydocket' && pinInfo.state === 'no' && <span className="pin-msg error">✕ {pinInfo.label}</span>}
            </div>
            </div>
          </div>

          <label className="whatsapp-opt">
            <input
              type="checkbox"
              checked={whatsappOptIn}
              onChange={(e) => setWhatsappOptIn(e.target.checked)}
            />
            <span>📱 Get order updates on WhatsApp</span>
          </label>
        </section>

        <section className="card-box">
          <h2>2. Payment method</h2>
          <div className="pay-methods">
            {availableMethods.map((m) => (
              <label key={m.id} className={"pay-opt " + (activeMethod === m.id ? "active" : "")}>
                <input type="radio" name="pay" checked={activeMethod === m.id}
                  onChange={() => setMethod(m.id)} />
                <div><strong>{m.label}</strong><span>{m.hint}</span></div>
              </label>
            ))}
          </div>
          {activeMethod === 'upi' && <p className="muted">Pay securely via UPI (GPay, PhonePe, Paytm, BHIM) in the Razorpay window.</p>}
          {activeMethod === 'card' && <p className="muted">Pay securely by card inside the Razorpay window.</p>}
          {!canPay
            ? <p className="error">Online payment is temporarily unavailable. Please try again shortly.</p>
            : <p className="ok tiny">Secure online payment via Razorpay (UPI, card, netbanking &amp; wallets).</p>}
          {!user?.id && (
            <p className="muted small">
              Sign in before paying so your order can be saved to your account. <Link to="/login">Sign in</Link>
            </p>
          )}
        </section>
      </form>

      <aside className="co-right">
        <div className="card-box sticky">
          <h2>Order summary{buyNowItem ? ' — Buy Now' : ''}</h2>
          {buyNowItem && <p className="muted tiny">Checking out this item only — your cart is untouched.</p>}
          <ul className="sum-items">
            {effCart.map((c) => (
              <li key={c.key}>
                <span>{c.name}{(c.colorName || c.color) ? ` (${c.colorName || c.color})` : ''}{c.size ? ` (Size ${c.size})` : ''} x {c.qty}</span>
                <span>{formatINR(c.price * c.qty)}</span>
              </li>
            ))}
          </ul>
          <div className="sum-lines">
            <div><span>Subtotal</span><span>{formatINR(effSubtotal)}</span></div>
            <div><span>Shipping</span><span>{shippingFee === 0 ? 'FREE' : formatINR(shippingFee)}</span></div>
            {discount > 0 && (
              <div className="discount-line">
                <span>Coupon ({appliedCoupon})</span>
                <span>− {formatINR(discount)}</span>
              </div>
            )}
            <div className="total"><span>Total</span><span>{formatINR(total)}</span></div>
          </div>
          {pinInfo.state === 'ok' && (
            <p className="pin-promise">🚚 {pinInfo.label}</p>
          )}
          {pinInfo.state === 'no' && (
            <p className="error tiny">{pinInfo.label}</p>
          )}

          <div className="coupon-box">
            {appliedCoupon ? (
              <div className="coupon-applied">
                <span>🎟️ <strong>{appliedCoupon}</strong> — saved {formatINR(discount)}</span>
                <button type="button" className="linklike" onClick={removeCoupon}>Remove</button>
              </div>
            ) : (
              <div className="coupon-row">
                <input
                  value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                  placeholder="Coupon code"
                  aria-label="Coupon code"
                />
                <button type="button" className="btn btn-sm btn-ghost" onClick={applyCoupon} disabled={!couponInput.trim()}>
                  Apply
                </button>
              </div>
            )}
            {couponMsg && <p className={`tiny ${couponMsg.startsWith('✓') ? 'ok' : 'error'}`}>{couponMsg}</p>}
          </div>

          {err && <p className="error">{err}</p>}
          <button form="checkout-form" className="btn btn-gold btn-block" type="submit" disabled={paying || submitting || !activeMethod || !canPay || !user?.id}>
            {paying ? 'Processing...' : submitting ? 'Placing order...' : buyNowItem ? 'Pay & buy now' : 'Pay & place order'}
          </button>
        </div>
      </aside>
    </main>
  );
}
