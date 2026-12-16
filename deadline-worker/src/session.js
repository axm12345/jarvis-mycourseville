// The myCourseVille session cookie, encrypted at rest.
//
// The laptop uploads its session cookie (never the password). It is stored in KV sealed with
// AES-GCM under SESSION_KEY, a Worker secret that cannot be read back. Reading the KV value
// alone is therefore not enough to use the session.

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function importKey(keyB64) {
  const raw = fromBase64(keyB64 ?? "");
  if (raw.length !== 32) throw new Error("SESSION_KEY must be 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(keyB64, value) {
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(value));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
  return { iv: toBase64(iv), ct: toBase64(sealed) };
}

export async function unseal(keyB64, sealed) {
  const key = await importKey(keyB64);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(sealed.iv) },
    key,
    fromBase64(sealed.ct),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

const COOKIE_NAME = /^[\w.-]{1,100}$/;
// No separators or control characters: the value goes into a Cookie header as is.
const COOKIE_VALUE = /^[^\s;,"\\\x00-\x1f\x7f]{1,4096}$/;
const USERNAME = /^[\w.@-]{1,64}$/;

// Only a well-formed upload is accepted: { username, cookies: { name: value } }.
export function validSession(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { username, cookies } = body;
  if (typeof username !== "string" || !USERNAME.test(username)) return null;
  if (typeof cookies !== "object" || cookies === null || Array.isArray(cookies)) return null;
  const entries = Object.entries(cookies);
  if (entries.length === 0 || entries.length > 12) return null;
  for (const [name, value] of entries) {
    if (!COOKIE_NAME.test(name) || typeof value !== "string" || !COOKIE_VALUE.test(value)) return null;
  }
  return { username, cookies: Object.fromEntries(entries) };
}
