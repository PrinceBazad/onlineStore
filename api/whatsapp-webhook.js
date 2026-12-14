// WhatsApp Cloud API webhook — delivery receipts + incoming messages.
//
// GET  /api/whatsapp-webhook  -> Meta verification handshake.
// POST /api/whatsapp-webhook  -> Meta event pushes (statuses + messages).
//
// After deploy, subscribe in Meta App Dashboard:
//   WhatsApp -> Configuration -> Webhook -> Callback URL + Verify token.
// Env: WHATSAPP_VERIFY_TOKEN (must match the token pasted in Meta),
//      WHATSAPP_APP_SECRET (Meta App Settings -> Basic; enables verified retries).

import crypto from 'crypto';
import { sendWhatsApp } from '../shared/whatsapp.mjs';

const VERIFY_TOKEN = String(
  process.env.WHATSAPP_VERIFY_TOKEN || 'laxmi-wa-verify-7X9k2Q8m'
).trim();
const APP_SECRET = String(process.env.WHATSAPP_APP_SECRET || '').trim();

const retryingMessages = new Set();
const MAX_TRANSIENT_RETRIES = 1;
const RETRY_DELAY_MS = 1000;

export const config = {
  api: { bodyParser: false },
};

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function verifyMetaSignature(rawBody, signature) {
  if (!APP_SECRET || !signature) return false;
  const expected = Buffer.from(
    `sha256=${crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex')}`
  );
  const actual = Buffer.from(String(signature));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function logStatus(s) {
  const id = s?.id || s?.message_id || '?';
  const st = s?.status || '?';
  const to = s?.recipient_id || '?';
  const ts = s?.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : '';
  const err = s?.errors?.[0];
  console.log(
    `[whatsapp-webhook] status=${st} msgId=${id} to=${to} ${ts}` +
      (err ? ` ERROR ${err.code} ${err.title || ''} ${err.error_data?.details || err.message || ''}` : '')
  );
}

function placedOrderRetryData(status) {
  const parts = String(status?.biz_opaque_callback_data || '').split(':');
  if (parts.length !== 6 || parts[0] !== 'lchwa' || parts[1] !== 'placed') return null;
  try {
    const retryCount = Number(parts[2]);
    const id = decodeURIComponent(parts[3]);
    const total = Number(parts[4]);
    const paymentMode = decodeURIComponent(parts[5]);
    if (!Number.isInteger(retryCount) || retryCount < 0 || !id || !Number.isFinite(total)) return null;
    return { retryCount, order: { id, total, paymentMode } };
  } catch {
    return null;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryTransientFailure(status) {
  const error = status?.errors?.[0];
  if (status?.status !== 'failed' || Number(error?.code) !== 131000) return;

  const data = placedOrderRetryData(status);
  const messageId = String(status?.id || status?.message_id || '');
  const recipient = String(status?.recipient_id || '').replace(/\D/g, '');
  if (!data || !messageId || !recipient) {
    console.warn('[whatsapp-webhook] 131000 cannot be retried: missing order callback data');
    return;
  }
  if (data.retryCount >= MAX_TRANSIENT_RETRIES) {
    console.warn(`[whatsapp-webhook] retry limit reached for order ${data.order.id}`);
    return;
  }
  if (retryingMessages.has(messageId)) return;
  if (retryingMessages.size >= 1000) {
    retryingMessages.delete(retryingMessages.values().next().value);
  }
  retryingMessages.add(messageId);

  await delay(RETRY_DELAY_MS);
  const result = await sendWhatsApp({
    to: recipient,
    type: 'placed',
    order: data.order,
    retryCount: data.retryCount + 1,
  });
  if (result.ok) {
    console.log(`[whatsapp-webhook] retried 131000 for order ${data.order.id}: accepted by WhatsApp`);
  } else {
    console.error(`[whatsapp-webhook] retry failed for order ${data.order.id}:`, result.details || result.error);
  }
}

function logMessage(m) {
  const from = m?.from || '?';
  const type = m?.type || '?';
  const ts = m?.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : '';
  const text = m?.text?.body || m?.button?.text || m?.interactive?.button_reply?.title || '';
  console.log(`[whatsapp-webhook] inbound type=${type} from=${from} ${ts} text=${JSON.stringify(text)}`);
}

export default async function handler(req, res) {
  // ---- Verification handshake (Meta calls this once on Subscribe) ----
  if (req.method === 'GET') {
    const q = req.query || {};
    const mode = q['hub.mode'];
    const token = q['hub.verify_token'];
    const challenge = q['hub.challenge'];
    if (mode === 'subscribe' && token === VERIFY_TOKEN && challenge) {
      console.log('[whatsapp-webhook] verified OK');
      res.setHeader('Content-Type', 'text/plain');
      return res.status(200).send(challenge);
    }
    console.log('[whatsapp-webhook] verify FAILED (token mismatch)');
    return res.status(403).send('Forbidden');
  }

  // ---- Event notifications ----
  if (req.method === 'POST') {
    try {
      const rawBody = await readRawBody(req);
      let body;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON body' });
      }
      const signatureValid = verifyMetaSignature(rawBody, req.headers['x-hub-signature-256']);
      if (APP_SECRET && !signatureValid) {
        console.warn('[whatsapp-webhook] invalid Meta signature');
        return res.status(401).json({ error: 'Invalid webhook signature' });
      }
      if (!APP_SECRET) {
        console.warn('[whatsapp-webhook] WHATSAPP_APP_SECRET is not set; failed-message retries are disabled');
      }

      const entries = body?.entry || [];
      for (const e of entries) {
        for (const c of e?.changes || []) {
          const v = c?.value || {};
          for (const s of v?.statuses || []) {
            logStatus(s);
            if (signatureValid) await retryTransientFailure(s);
          }
          for (const m of v?.messages || []) logMessage(m);
          if (!v?.statuses?.length && !v?.messages?.length) {
            console.log('[whatsapp-webhook] event:', JSON.stringify(v).slice(0, 500));
          }
        }
      }
    } catch (err) {
      console.error('[whatsapp-webhook] parse error:', err?.message || err);
    }
    // Acknowledge after the bounded retry so Meta does not replay this event.
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
