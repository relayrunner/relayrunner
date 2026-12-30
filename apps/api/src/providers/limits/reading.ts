// A provider account as the dashboard and the weekly digest read it: through the workspace's Router,
// so they share the jobs' readings and leave a provider alone while it asks to be.
import type { Env } from "../../env.ts";
import { log } from "../../log.ts";
import type { GroundboxAccount } from "../connections/billing/groundbox.ts";
import type { AvreaAccount } from "./avrea.ts";
import type { JogAccount } from "./jog.ts";
import type { AccountReading } from "./types.ts";

interface ReadAccounts {
  avrea: AvreaAccount;
  groundbox: GroundboxAccount;
  jog: JogAccount;
}

/** Never throws: without an answer from the Router, the account couldn't be read. */
export async function accountReading<P extends keyof ReadAccounts>(
  env: Pick<Env, "ROUTER">,
  workspaceId: string,
  provider: P,
): Promise<AccountReading<ReadAccounts[P]>> {
  try {
    const reading = await env.ROUTER.getByName(workspaceId).providerAccount(workspaceId, provider);
    return reading as AccountReading<ReadAccounts[P]>;
  } catch (error) {
    log.warn("provider.account_unreadable", "router didn't read the provider account", {
      workspaceId,
      provider,
      error,
    });
    return { ok: false, reason: "read_failed" };
  }
}
