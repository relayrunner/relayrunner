/** HMAC-SHA256 for signed tokens and webhooks, and a constant-time compare for checking them. */

/** An HMAC-SHA256 signing key from a secret's text or bytes. Import once and sign many times. */
export function hmacKey(secret: string | Uint8Array) {
  const raw = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function hmacSign(key: CryptoKey, data: string) {
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

/** Compares two strings in time that doesn't depend on where they differ. */
export function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
