import { initializeApp } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, runTransaction } from 'firebase/firestore';

// Firebase configuration - Replace with your own Firebase project credentials
// Get these from: https://console.firebase.google.com → Project Settings → General → Your apps
const firebaseConfig = {
  apiKey: "AIzaSyBq2vkuVE8HjCAwZjaP9WG_OkMZ6L8c-VQ",
  authDomain: "laxmiclothhouse-store.firebaseapp.com",
  projectId: "laxmiclothhouse-store",
  storageBucket: "laxmiclothhouse-store.firebasestorage.app",
  messagingSenderId: "743100785287",
  appId: "1:743100785287:web:a0cf377a9f9c20dda70e22",
  measurementId: "G-4P5Z648LPH"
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

// Atomically prepend new items to the array stored in a document's `data`
// field, keyed by `id`. Firestore transactions serialize concurrent writers,
// so two orders/payments placed at the same time (different accounts/devices)
// can no longer overwrite each other — the previous whole-array setDoc write
// was last-writer-wins and silently dropped the earlier record. Returns the
// merged array (or null when Firestore is unavailable/failed).
export async function firestoreAppendArray(collection, docId, newItems) {
  if (!db || !Array.isArray(newItems) || !newItems.length) return null;
  try {
    const ref = doc(db, collection, docId);
    const merged = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(ref);
      const existing = snap.exists() && Array.isArray(snap.data().data) ? snap.data().data : [];
      const ids = new Set(newItems.map((i) => String(i?.id)));
      const result = [...newItems, ...existing.filter((i) => i && !ids.has(String(i.id)))];
      transaction.set(ref, sanitizeForFirestore({ data: result, updatedAt: Date.now() }), { merge: true });
      return result;
    });
    return merged;
  } catch (err) {
    console.warn('firestoreAppendArray error:', err.message);
    return null;
  }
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
