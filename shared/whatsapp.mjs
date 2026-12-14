// ─────────────────────────────────────────────────────────────
// shared/whatsapp.mjs — WhatsApp order notifications.
//
// Channel 1 (preferred): META WHATSAPP CLOUD API (direct, no
// middleman, ~₹0.11/utility message in India).
//   Env vars (set in Vercel):
//     WHATSAPP_ACCESS_TOKEN    — permanent System User token
//     WHATSAPP_PHONE_NUMBER_ID — from Meta App → API Setup
//     WHATSAPP_TEMPLATE_NAME   — approved template (default: order_update)
//     WHATSAPP_GRAPH_VERSION   — Graph API version (default: v23.0)
//
// Channel 2 (fallback): Twilio WhatsApp — used automatically when
//   the Meta env vars are absent but Twilio's are present:
//     TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM
//
// If neither channel is configured, sending skips gracefully.
// ─────────────────────────────────────────────────────────────

const META_TOKEN      = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
const META_PHONE_ID   = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
const TEMPLATE_NAME   = String(process.env.WHATSAPP_TEMPLATE_NAME || 'order_update').trim();
// Language code of the approved template, e.g. "en" or "en_US".
const TEMPLATE_LANG   = String(process.env.WHATSAPP_TEMPLATE_LANG || 'en').trim();
// Set WHATSAPP_TEMPLATE_PARAMS=0 for templates that have no variables
// (e.g. hello_world) - Meta rejects body parameters for those.
const TEMPLATE_PARAMS = String(process.env.WHATSAPP_TEMPLATE_PARAMS || '1').trim() !== '0';
// Marketing template used for sale announcements (WhatsApp category: Marketing).
// Expected variables: {{1}} customer name, {{2}} sale name, {{3}} offer +
// validity, {{4}} catalogue link.
// Default MUST match the APPROVED template in the WABA (sale_notify) — a name
// that does not exist there makes Meta reject every sale broadcast.
const SALE_TEMPLATE_NAME = String(process.env.WHATSAPP_SALE_TEMPLATE_NAME || 'sale_notify').trim();
const SALE_TEMPLATE_LANG = String(process.env.WHATSAPP_SALE_TEMPLATE_LANG || 'en').trim();
const GRAPH_VERSION   = String(process.env.WHATSAPP_GRAPH_VERSION || 'v23.0').trim();
const APP_ORIGIN      = process.env.APP_ORIGIN || 'https://laxmiclothhouse-store.vercel.app';

const TWILIO_SID      = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_TOKEN    = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_FROM     = process.env.TWILIO_WHATSAPP_FROM || '';

const money = (n) => 'Rs. ' + Number(n || 0).toLocaleString('en-IN');

export function buildWhatsAppLink(text, phone = '') {
  const msg = encodeURIComponent(String(text || ''));
  if (phone) {
    const p = String(phone).replace(/\D/g, '');
    return `https://wa.me/${p}?text=${msg}`;
  }
  return `https://wa.me/?text=${msg}`;
}

export function productShareText(product) {
  const name  = product.name || 'this product';
  const price = money(product.price || 0);
  return `Check out "${name}" (₹${price}) at Laxmiclothhouse: ${APP_ORIGIN}/#/product/${product.id || ''}`;
}

// ── Meta Cloud API helpers ───────────────────────────────────

const STATUS_WORD = {
  placed: 'placed', confirmed: 'confirmed', packed: 'packed',
  shipped: 'shipped', delivered: 'delivered', cancelled: 'cancelled', refund: 'refund',
};

function metaTemplatePayload(type, order, toE164, retryCount) {
  const o = order || {};
  const id = o.id || '';
  const name = o.customerName || 'there';
  const track = `${APP_ORIGIN}/#/track?order=${encodeURIComponent(id)}`;

  // {{4}} — a short context line per status (never empty: template
  // variables must all be filled for Meta to accept the message).
  let extra = `Track: ${track}`;
  if (type === 'placed') extra = `Total: ${money(o.total)} · Payment: ${o.paymentMode || 'online'}. ${track}`;
  else if (type === 'confirmed') extra = `Total: ${money(o.total)}. We start packing soon.`;
  else if (type === 'packed') extra = `It will ship soon. ${track}`;
  else if (type === 'shipped' && o.trackingNo) extra = `Tracking (${o.courier || 'courier'}): ${o.trackingNo}. ${track}`;
  else if (type === 'delivered') extra = 'Thanks for shopping with us!';
  else if (type === 'cancelled') {
    const reason = String(o.note || o.cancelNote || '').trim();
    extra = reason
      ? `Reason: ${reason}. If this was unexpected, just reply to this message.`
      : 'If this was unexpected, just reply to this message.';
  }
  else if (type === 'refund') {
    extra = `Refund of ₹${money(o.total || 0)} initiated. It will be credited back to your original payment method within 5-7 working days. ${track}`;
  }

  const template = {
    name: TEMPLATE_NAME,
    language: { code: TEMPLATE_LANG },
  };

  // Templates with no variables (e.g. hello_world) must not receive a
  // body component - Meta rejects parameters for templates without
  // placeholders. WHATSAPP_TEMPLATE_PARAMS=0 skips them.
  if (TEMPLATE_PARAMS) {
    template.components = [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: name },
          { type: 'text', text: id },
          { type: 'text', text: STATUS_WORD[type] || 'updated' },
          { type: 'text', text: extra },
        ],
      },
    ];
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toE164,
    type: 'template',
    template,
  };

  // Meta echoes this opaque value in the status webhook, letting a transient
  // delivery failure be retried without storing the customer's message data.
  if (type === 'placed' && id) {
    payload.biz_opaque_callback_data = [
      'lchwa',
      'placed',
      String(retryCount),
      encodeURIComponent(id),
      String(Number(o.total) || 0),
      encodeURIComponent(o.paymentMode || 'online'),
    ].join(':');
  }

  return payload;
}

async function postMetaMessage(payload, label) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${META_PHONE_ID}/messages`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${META_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || `HTTP ${resp.status}`;
      const code = data?.error?.code ?? '?';
      const subcode = data?.error?.error_subcode ?? '?';
      const trace = data?.error?.fbtrace_id ?? '?';
      console.error('[whatsapp] META ERROR:', resp.status, `code=${code} subcode=${subcode}`, msg, `trace=${trace}`);
      return { ok: false, error: 'meta-send-failed', details: msg };
    }
    const msgId = data?.messages?.[0]?.id || '';
    console.log('[whatsapp] META SUCCESS:', { msgId, label });
    return { ok: true, result: { msgId, status: 'accepted', channel: 'meta' } };
  } catch (err) {
    console.error('[whatsapp] META ERROR:', err.message);
    return { ok: false, error: 'meta-send-failed', details: err.message };
  }
}

async function sendViaMeta(type, order, phone, retryCount) {
  return postMetaMessage(metaTemplatePayload(type, order, phone, retryCount), type);
}

// ── Twilio fallback (kept from the original version) ─────────

async function sendViaTwilioRaw(message, phone, label) {
  try {
    // Twilio REST API directly (no SDK dependency): HTTP basic auth with the
    // account SID + auth token, form-encoded body.
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(TWILIO_SID)}/Messages.json`;
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const payload = new URLSearchParams({
      From: TWILIO_FROM,           // e.g. "whatsapp:+14155229999"
      To: `whatsapp:+${phone}`,
      Body: message,
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: payload,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[whatsapp] TWILIO ERROR:', res.status, data.message || data);
      return { ok: false, error: 'twilio-send-failed', details: data.message || `twilio-http-${res.status}` };
    }
    console.log('[whatsapp] TWILIO SUCCESS:', { sid: data.sid, label });
    return { ok: true, result: { msgId: data.sid, status: data.status, channel: 'twilio' } };
  } catch (err) {
    console.error('[whatsapp] TWILIO ERROR:', err.message);
    return { ok: false, error: 'twilio-send-failed', details: err.message || String(err) };
  }
}

async function sendViaTwilio(type, order, phone) {
  return sendViaTwilioRaw(renderWhatsApp(type, order), phone, type);
}

// ── Plain-text templates (Twilio path) ───────────────────────

export function renderWhatsApp(type, orderRaw) {
  const o  = orderRaw || {};
  const id = o.id || '';
  const name = o.customerName || 'there';
  const total = money(o.total);
  const mode  = o.paymentMode || 'online';
  const track = `${APP_ORIGIN}/#/track?order=${encodeURIComponent(id || '')}`;

  const COPY = {
    placed:    `Order Placed - ${id}\n\nHi ${name}! We have received your order.\n\nTotal: ${total}\nPayment: ${mode}\n\nTrack: ${track}`,
    confirmed: `Order Confirmed - ${id}\n\nHi ${name}! Your order has been confirmed.\n\nTotal: ${total}`,
    packed:    `Order Packed - ${id}\n\nHi ${name}! Your order has been packed and will ship soon.`,
    shipped:   `Order Shipped - ${id}\n\nHi ${name}! Your order is on the way!${o.trackingNo ? `\nTracking: ${o.trackingNo}` : ''}`,
    delivered: `Order Delivered - ${id}\n\nHi ${name}! Your order has been delivered.`,
    cancelled: `Order Cancelled - ${id}\n\nHi ${name}, your order has been cancelled.`,
    refund: `Refund Initiated - ${id}\n\nHi ${name}, your refund of ${total} has been initiated. It will be credited back to your original payment method within 5-7 working days.\n\nTrack: ${track}`,
  };

  return COPY[type] || COPY.placed;
}

// ── Core send function ───────────────────────────────────────

export async function sendWhatsApp({ to, type, order, retryCount = 0 }) {
  const phone = String(to || '').replace(/\D/g, '');
  if (!phone || phone.length < 10) {
    console.log('[whatsapp] FAIL: invalid phone', phone);
    return { ok: false, error: 'invalid-phone' };
  }

  // E.164: Indian numbers get the 91 prefix.
  const fullPhone = phone.startsWith('91') && phone.length === 12 ? phone : '91' + phone;

  // Channel 1 — Meta Cloud API when configured.
  if (META_TOKEN && META_PHONE_ID) {
    return sendViaMeta(type, order, `+${fullPhone}`, retryCount);
  }

  // Channel 2 — Twilio fallback.
  if (TWILIO_SID && TWILIO_TOKEN && TWILIO_FROM) {
    console.log('[whatsapp] Meta not configured — falling back to Twilio');
    return sendViaTwilio(type, order, fullPhone);
  }

  console.log('[whatsapp] FAIL: no WhatsApp channel configured (set WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID)');
  return { ok: false, error: 'no-whatsapp-channel' };
}

// ── Sale announcements (marketing template) ─────────────────────

/** Offer line + catalogue link shared by the WhatsApp and plain-text paths. */
export function saleOfferText(sale) {
  const s = sale || {};
  const value = Number(s.value || 0);
  const amount = s.discountType === 'flat'
    ? `Rs. ${value.toLocaleString('en-IN')} off`
    : `${value}% off`;
  let valid = 'Limited time only';
  if (s.endsAt) {
    const d = new Date(s.endsAt);
    if (!Number.isNaN(d.getTime())) {
      valid = `Valid till ${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`;
    }
  }
  return { amount, valid, link: `${APP_ORIGIN}/#/catalog` };
}

function metaSalePayload(sale, name, toE164) {
  const s = sale || {};
  const { amount, valid, link } = saleOfferText(s);
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toE164,
    type: 'template',
    template: {
      name: SALE_TEMPLATE_NAME,
      language: { code: SALE_TEMPLATE_LANG },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: name || 'there' },
            { type: 'text', text: String(s.name || 'Special sale') },
            { type: 'text', text: `${amount} - ${valid}` },
            { type: 'text', text: link },
          ],
        },
      ],
    },
  };
}

export function renderSaleWhatsApp(sale, name = 'there') {
  const s = sale || {};
  const { amount, valid, link } = saleOfferText(s);
  return `Sale at Laxmiclothhouse!\n\nHi ${name}! "${String(s.name || 'Special sale')}" is live: ${amount}. ${valid}\n\nShop: ${link}`;
}

/**
 * Sale announcement for one customer. Uses the approved MARKETING template
 * WHATSAPP_SALE_TEMPLATE_NAME (default "sale_alert"; variables: {{1}} name,
 * {{2}} sale name, {{3}} offer + validity, {{4}} catalogue link).
 * Falls back to a Twilio plain-text message when Meta is not configured.
 */
export async function sendSaleWhatsApp({ to, name, sale }) {
  const phone = String(to || '').replace(/\D/g, '');
  if (!phone || phone.length < 10) {
    console.log('[whatsapp] FAIL: invalid phone', phone);
    return { ok: false, error: 'invalid-phone' };
  }
  const fullPhone = phone.startsWith('91') && phone.length === 12 ? phone : '91' + phone;

  if (META_TOKEN && META_PHONE_ID && SALE_TEMPLATE_NAME) {
    return postMetaMessage(metaSalePayload(sale, name, `+${fullPhone}`), 'sale');
  }
  if (TWILIO_SID && TWILIO_TOKEN && TWILIO_FROM) {
    console.log('[whatsapp] Meta not configured - falling back to Twilio for sale');
    return sendViaTwilioRaw(renderSaleWhatsApp(sale, name), fullPhone, 'sale');
  }
  console.log('[whatsapp] FAIL: no WhatsApp channel configured (set WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID)');
  return { ok: false, error: 'no-whatsapp-channel' };
}
