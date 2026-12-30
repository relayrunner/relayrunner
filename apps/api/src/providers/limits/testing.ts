// Helpers for the tests of the providers' limits files.
import type { HostedProviderId } from "@relayrunner/providers";
import { accountCheck } from "../../routing/running-limits.ts";
import type { LimitsContext, ProviderLimits } from "./types.ts";

/** What stops a job on `label`, once the jobs with the labels in `sent` went out after the reading. */
export function noRoomFor<Account>(
  provider: HostedProviderId,
  limits: ProviderLimits<Account>,
  account: Account,
  sent: string[],
  label: string,
) {
  const { rooms = [], seen = [] } = limits.limitsFor(account, { repo: "acme/app", label });
  for (const room of rooms) {
    const full = accountCheck(provider, label, room, seen, null)?.limitOn(sent);
    if (full) return "room" in full ? full.room : full.running;
  }
  return null;
}

/** What `readAccount` is given, with every request answered by `fetcher`. */
export const limitsContext = (
  fetcher: (input: RequestInfo | URL) => Promise<Response>,
  options: Record<string, string> = {},
): LimitsContext => ({
  token: "made-up-key",
  options,
  fetch: fetcher as typeof fetch,
  optional: (part) => part.catch(() => null),
  githubAccount: async () => "acme",
  lasting: (_name, read) => read(),
});
