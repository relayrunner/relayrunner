// Where a leased machine reads its runner's JIT config itself, for a provider whose start request is
// too small to carry it (an adapter's fetchesJitConfig). The label's ProviderRunner keeps the config
// until its one read (takeJitConfig).
import type { Env } from "../../env.ts";

const TOKEN = /^rcfg_[0-9a-f]{64}$/;

export const isConfigToken = (token: string | undefined): token is string =>
  !!token && TOKEN.test(token);

/** A fresh address and token for a lease on `label`. The token goes in a header, so no URL has it. */
export function jitConfigSource(env: Pick<Env, "BETTER_AUTH_URL">, label: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    url: new URL(`/api/runner-config/${label}`, env.BETTER_AUTH_URL).toString(),
    token: `rcfg_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
  };
}
