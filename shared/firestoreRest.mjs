// ─────────────────────────────────────────────────────────────
// shared/firestoreRest.mjs — Minimal Firestore REST read/patch
// for server-side functions (no service account needed).
//
// The store keeps orders as ONE document: store/orders → { data: [...], updatedAt }.
// Server functions (e.g. the Delhivery webhook) use this to merge
// courier scan data into that document. Uses the public web API key
// (the same one already shipped in the client bundle), so writes only
// succeed if Firestore rules allow them — failures degrade gracefully.
// ─────────────────────────────────────────────────────────────

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'laxmiclothhouse-store';
const API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyBq2vkuVE8HjCAwZjaP9WG_OkMZ6L8c-VQ';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

// ── Decode Firestore REST typed values → plain JS ────────────
function decode(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return value.timestampValue;
  if ('stringValue' in value) return value.stringValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  if ('mapValue' in value) return decodeMap(value.mapValue.fields);
  return null;
}

function decodeMap(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decode(v);
  return out;
}

// ── Encode plain JS → Firestore REST typed values ────────────
function encode(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (Number.isInteger(value)) return { integerValue: String(value) };
  if (typeof value === 'number') return { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeMap(value) } };
  return { stringValue: String(value) };
}

function encodeMap(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = encode(v);
  return fields;
}

/** Read the orders document. Returns { ok, data (array), updateTime } . */
export async function getOrdersDoc() {
  try {
    const res = await fetch(`${BASE}/store/orders?key=${API_KEY}`);
    if (!res.ok) return { ok: false, error: `Firestore read failed (HTTP ${res.status})` };
    const json = await res.json();
    return {
      ok: true,
      data: decodeMap(json.fields || {}).data || [],
      updateTime: json.updateTime,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Read a store document as plain JS. Used for server-side campaign validation. */
export async function getStoreDoc(docId, idToken = '') {
  try {
    const res = await fetch(`${BASE}/store/${encodeURIComponent(docId)}?key=${API_KEY}`, {
      headers: idToken ? { Authorization: `Bearer ${idToken}` } : undefined,
    });
    if (!res.ok) return { ok: false, error: `Firestore read failed (HTTP ${res.status})` };
    const json = await res.json();
    return { ok: true, data: decodeMap(json.fields || {}), updateTime: json.updateTime };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Read one user profile. The bearer token is required by Firestore rules. */
export async function getUserDoc(uid, idToken = '') {
  try {
    const res = await fetch(`${BASE}/users/${encodeURIComponent(uid)}?key=${API_KEY}`, {
      headers: idToken ? { Authorization: `Bearer ${idToken}` } : undefined,
    });
    if (!res.ok) return { ok: false, error: `Firestore read failed (HTTP ${res.status})` };
    const json = await res.json();
    return { ok: true, data: decodeMap(json.fields || {}) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** List registered profiles for an authenticated administrator. */
export async function listUserDocs(idToken = '') {
  try {
    const res = await fetch(`${BASE}/users?pageSize=500&key=${API_KEY}`, {
      headers: idToken ? { Authorization: `Bearer ${idToken}` } : undefined,
    });
    if (!res.ok) return { ok: false, error: `Firestore user list failed (HTTP ${res.status})` };
    const json = await res.json();
    const documents = Array.isArray(json.documents) ? json.documents : [];
    return {
      ok: true,
      data: documents.map((doc) => {
        const name = String(doc.name || '');
        const uid = name.slice(name.lastIndexOf('/') + 1);
        return { uid, ...decodeMap(doc.fields || {}) };
      }),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Patch the orders document with a new array. Returns { ok, written } . */
export async function patchOrdersDoc(data) {
  const incoming = Array.isArray(data) ? data : [];
  let lastError = 'Firestore write failed';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let merged = incoming;
    let precondition = '';
    const fresh = await getOrdersDoc();
    if (fresh.ok) {
      const freshOrders = Array.isArray(fresh.data) ? fresh.data : [];
      if (freshOrders.length) {
        const incomingIds = new Set(
          incoming.filter((i) => i && i.id != null).map((i) => String(i.id))
        );
        const freshOnly = freshOrders.filter(
          (o) => o && o.id != null && !incomingIds.has(String(o.id))
        );
        merged = [...incoming, ...freshOnly];
      }
      if (fresh.updateTime) {
        precondition = `&currentDocument.updateTime=${encodeURIComponent(fresh.updateTime)}`;
      }
    }
    try {
      const mask = ['data', 'updatedAt']
        .map((f) => `updateMask.fieldPaths=${f}`)
        .join('&');
      const res = await fetch(`${BASE}/store/orders?key=${API_KEY}&${mask}${precondition}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            data: encode(merged),
            updatedAt: { integerValue: String(Date.now()) },
          },
        }),
      });
      if (res.ok) return { ok: true, written: true };
      const body = await res.text().catch(() => '');
      lastError = `Firestore write failed (HTTP ${res.status}) ${body.slice(0, 200)}`;
      if (res.status !== 409 && !/FAILED_PRECONDITION|failed-precondition|precondition/i.test(body)) break;
    } catch (err) {
      lastError = err.message;
      break;
    }
  }
  return { ok: false, written: false, error: lastError };
}
