import { AppError } from "@relayrunner/errors";
import { bearerToken } from "../auth/bearer.ts";
import { base64url } from "../base64url.ts";
import { sha256Hex } from "../sha256.ts";

export async function newPoolToken() {
  const token = "rrp_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, tokenHash: await sha256Hex(token) };
}

export async function poolTokenHash(headers: Headers) {
  const token = bearerToken(headers);
  if (!token || !/^rrp_[A-Za-z0-9_-]{43}$/.test(token)) throw new AppError("INVALID_TOKEN");
  return sha256Hex(token);
}
