import { initializeApp } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, runTransaction } from 'firebase/firestore';

// Firebase configuration - Replace with your own Firebase project credentials
// Get these from: https://console.firebase.google.com → Project Settings → General → Your apps
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

let app = null;
let db = null;
let initialized = false;

export function initFirebase() {
  if (initialized) return { app, db };
  try {
    app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    initialized = true;
  } catch (err) {
    console.warn('Firebase init failed:', err.message);
  }
  return { app, db };
}

export function isFirebaseReady() {
  return initialized && db !== null;
}

// Firestore helpers
export async function firestoreGet(collection, docId) {
  if (!db) return null;
  try {
    const snap = await getDoc(doc(db, collection, docId));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.warn('firestoreGet error:', err.message);
    return null;
  }
}

// Recursively strip Firestore-invalid values (undefined → null, NaN → null).
// Firestore accepts null but throws "Unsupported field value: undefined".
function sanitizeForFirestore(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (Array.isArray(value)) return value.map(sanitizeForFirestore);
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      out[k] = sanitizeForFirestore(value[k]);
    }
    return out;
  }
  return value;
}

export async function firestoreSet(collection, docId, data) {
  if (!db) return false;
  try {
    await setDoc(doc(db, collection, docId), sanitizeForFirestore(data), { merge: true });
    return true;
  } catch (err) {
    console.warn('firestoreSet error:', err.message);
    return false;
  }
}

const arrayWriteQueues = new Map();

function enqueueArrayWrite(key, task) {
  const tail = arrayWriteQueues.get(key) || Promise.resolve();
  const run = tail.catch(() => {}).then(task);
  arrayWriteQueues.set(key, run.catch(() => {}));
  return run;
}

function firestoreErrorCode(err) {
  return String(err?.code || '').split('/').pop().toLowerCase();
}

const RETRYABLE_FIRESTORE_CODES = new Set([
  'aborted',
  'already-exists',
  'cancelled',
  'deadline-exceeded',
  'failed-precondition',
  'internal',
  'resource-exhausted',
  'unavailable',
  'unknown',
]);

function isRetryableFirestoreError(err) {
  const code = firestoreErrorCode(err);
  if (code) return RETRYABLE_FIRESTORE_CODES.has(code);
  return /aborted|already exists|deadline|failed-precondition|resource-exhausted|retry|unavailable/i.test(String(err?.message || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runArrayTransaction(collection, docId, items, mode) {
  const ref = doc(db, collection, docId);
  return runTransaction(db, async (transaction) => {
    const snap = await transaction.get(ref);
    const existing = snap.exists() && Array.isArray(snap.data().data) ? snap.data().data : [];
    let result;
    if (mode === 'upsert') {
      const incomingById = new Map(
        items.filter((i) => i && i.id != null).map((i) => [String(i.id), i])
      );
      const existingIds = new Set(
        existing.filter((i) => i && i.id != null).map((i) => String(i.id))
      );
      const fresh = items.filter((i) => i && i.id != null && !existingIds.has(String(i.id)));
      const idless = items.filter((i) => !i || i.id == null);
      result = [
        ...idless,
        ...fresh,
        ...existing.map((e) => (e && e.id != null ? incomingById.get(String(e.id)) || e : e)),
      ];
    } else {
      const ids = new Set(items.map((i) => String(i?.id)));
      result = [...items, ...existing.filter((i) => i && !ids.has(String(i.id)))];
    }
    transaction.set(ref, sanitizeForFirestore({ data: result, updatedAt: Date.now() }), { merge: true });
    return result;
  }, { maxAttempts: 25 });
}

async function transactArrayWithRetries(collection, docId, items, mode) {
  const maxRounds = 8;
  let lastErr = null;
  for (let attempt = 0; attempt < maxRounds; attempt += 1) {
    try {
      return await runArrayTransaction(collection, docId, items, mode);
    } catch (err) {
      lastErr = err;
      if (!isRetryableFirestoreError(err) || attempt === maxRounds - 1) break;
      const delay = Math.min(4000, 250 * 2 ** attempt) + Math.random() * 250;
      console.warn(
        `[Firestore] ${mode} ${collection}/${docId} attempt ${attempt + 1} failed (${firestoreErrorCode(err) || err?.message}); retrying in ${Math.round(delay)}ms`
      );
      await sleep(delay);
    }
  }
  console.warn(`firestore ${mode}Array error:`, lastErr?.message || lastErr);
  return null;
}

export async function firestoreAppendArray(collection, docId, newItems) {
  if (!db || !Array.isArray(newItems) || !newItems.length) return null;
  return enqueueArrayWrite(`${collection}/${docId}`, () =>
    transactArrayWithRetries(collection, docId, newItems, 'append')
  );
}

export async function firestoreUpsertArray(collection, docId, items) {
  if (!db || !Array.isArray(items) || !items.length) return null;
  return enqueueArrayWrite(`${collection}/${docId}`, () =>
    transactArrayWithRetries(collection, docId, items, 'upsert')
  );
}

export function firestoreListen(collection, docId, callback) {
  if (!db) return () => {};
  try {
    return onSnapshot(
      doc(db, collection, docId),
      (snap) => {
        if (snap.exists()) {
          callback(snap.data());
        }
      },
      (err) => console.warn('firestoreListen error:', err?.message || err)
    );
  } catch (err) {
    console.warn('firestoreListen error:', err.message);
    return () => {};
  }
}

export { db, app };
