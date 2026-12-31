// A JIT runner's config with a real key, for the tests that speak the runner protocol.
const fromBase64Url = (value: string) => Buffer.from(value, "base64url").toString("base64");
const encodeFile = (value: unknown) =>
  Buffer.from(`\uFEFF${JSON.stringify(value)}`).toString("base64");

/** The encoded config GitHub answers `generate-jitconfig` with, and the key that checks its runner. */
export async function testJitConfig(broker: string, tokenUrl: string) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSA-PSS",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const key = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const encoded = Buffer.from(
    JSON.stringify({
      ".runner": encodeFile({ AgentId: "12", AgentName: "pick-1", ServerUrlV2: broker }),
      ".credentials": encodeFile({ Data: { ClientId: "client", AuthorizationUrl: tokenUrl } }),
      ".credentials_rsaparams": encodeFile({
        d: fromBase64Url(key.d!),
        dp: fromBase64Url(key.dp!),
        dq: fromBase64Url(key.dq!),
        exponent: fromBase64Url(key.e!),
        inverseQ: fromBase64Url(key.qi!),
        modulus: fromBase64Url(key.n!),
        p: fromBase64Url(key.p!),
        q: fromBase64Url(key.q!),
      }),
    }),
  ).toString("base64");
  return { encoded, publicKey: pair.publicKey };
}
