// Encrypted storage on this device, for secrets the user asks the dashboard to remember (Playground API
// keys). Browser-only.
//
// Each secret is encrypted with AES-256-GCM. The encryption key is generated on this device as a
// non-extractable Web Crypto key and kept in IndexedDB: the browser can use it to decrypt, but neither
// this code nor anyone reading the browser's storage can read the key out. localStorage only ever holds
// ciphertext, bound to its slot name (additional authenticated data), so a copied value cannot be
// decrypted elsewhere or moved to another slot. Signing out deletes the key and every stored secret.
//
// What it protects against: someone reading localStorage or the browser profile files, browser sync or
// backups, extensions that dump storage. What it cannot protect against: code running on this page
// itself (an XSS), which can ask the browser to decrypt like the dashboard does.

const DB = "xgmem-secure";
const STORE = "keys";
const KEY_ID = "device-key";
const PREFIX = "xgmem.secret.";

export const secureStorageAvailable = () => typeof window !== "undefined" && !!window.crypto?.subtle && !!window.indexedDB && window.isSecureContext;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(req.result);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      })
  );
}

/** This device's key: created once, non-extractable. */
async function deviceKey(): Promise<CryptoKey> {
  const existing = await idb<CryptoKey | undefined>("readonly", (s) => s.get(KEY_ID));
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await idb("readwrite", (s) => s.put(key, KEY_ID));
  return key;
}

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aad = (name: string) => new TextEncoder().encode(`xgmem:${name}`);

export async function saveSecret(name: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(name) }, await deviceKey(), new TextEncoder().encode(value));
  localStorage.setItem(PREFIX + name, JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) }));
}

/** The secret, or "" when there is none or it cannot be decrypted (then it is removed). */
export async function loadSecret(name: string): Promise<string> {
  const raw = localStorage.getItem(PREFIX + name);
  if (!raw) return "";
  try {
    const { iv, ct } = JSON.parse(raw);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: aad(name) }, await deviceKey(), unb64(ct));
    return new TextDecoder().decode(pt);
  } catch {
    localStorage.removeItem(PREFIX + name);
    return "";
  }
}

export const removeSecret = (name: string) => localStorage.removeItem(PREFIX + name);

/** Deletes every stored secret and the device key (sign-out). Also removes plain-text keys from older versions. */
export async function clearSecrets() {
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) || k.startsWith("xgmem.playground.key.")) localStorage.removeItem(k);
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}
