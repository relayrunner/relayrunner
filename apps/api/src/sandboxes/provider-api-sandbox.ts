// The mock as a sandbox provider (src/sandboxes/adapter.ts), the older lifecycle that starts a
// runner after GitHub queues the job. The Router's own path, which leases the runner during the
// pick, is src/providers/compute/. This goes when SandboxRunner does.
import { leaseCancelled, type StartResult } from "@relayrunner/provider-adapter";
import { providerApiAdapter } from "@relayrunner/provider-adapter/provider-api";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import { errorMessage } from "../errors.ts";
import { hasProviderApi } from "../providers/connections/provider-api-config.ts";
import {
  adapterContext,
  leaseFor,
  newRequestId,
  providerApiAccount,
  providerApiConfig,
  type ProviderApiAccount,
} from "../providers/compute/provider-api.ts";
import type { SandboxAdapter, SandboxFailure } from "./adapter.ts";

const apiAdapter = providerApiAdapter();

/** What a refused start means to the sandbox lifecycle (src/sandboxes/adapter.ts). */
export function sandboxFailure(result: StartResult & { ok: false }): SandboxFailure {
  const { refusal } = result;
  if (!refusal) return { ok: false, reason: "error", message: result.message };
  const said = ` (${refusal.detailCode ?? refusal.code})`;
  if (refusal.code === "unavailable" || refusal.code === "rate_limited")
    return { ok: false, reason: "full", message: `the provider is full${said}` };
  if (refusal.code === "unauthenticated" || refusal.code === "forbidden")
    return { ok: false, reason: "auth", message: "the provider refused our key" };
  if (refusal.code === "unsupported")
    return { ok: false, reason: "error", message: `the provider can't serve this job${said}` };
  if (refusal.code === "quota_exceeded")
    return { ok: false, reason: "error", message: `the partner account can't pay${said}` };
  return { ok: false, reason: "error", message: result.message };
}

/** An adapter for one Provider API provider (src/sandboxes/adapter.ts). */
export function providerApiSandbox(id: SandboxProviderId): SandboxAdapter<ProviderApiAccount> {
  return {
    id,
    // Every workspace can use it once the provider is configured: RelayRunner's partner account
    // pays, so there's nothing for the workspace to connect. Adding the step to the runner order is
    // what opts it in (the dashboard offers it behind `provider-api`).
    connected: async (db, _workspaceId, env) =>
      providerApiConfig(env, id) !== null || (await hasProviderApi(db, id)),
    // No local cap: the ProviderRunner asks the provider when GitHub queues the job, and it says full with a 429
    // (src/routing/api-provider-pick.ts).
    limit: async (db, workspaceId, env) =>
      (await providerApiSandbox(id).connected(db, workspaceId, env))
        ? Number.POSITIVE_INFINITY
        : null,
    account: (env, db, workspaceId) => providerApiAccount(env, db, id, workspaceId),
    async start(_env, account, spec) {
      const requestId = newRequestId();
      const result = await apiAdapter.start(
        adapterContext(),
        account,
        leaseFor(spec, requestId, account.customer),
      );
      // Anything but a 202 is cancelled, so a start the provider half made is stopped.
      if (!result.ok && !leaseCancelled(result))
        await apiAdapter
          .cancel(adapterContext(), account, requestId, "not_online")
          .catch(() => undefined);
      if (!result.ok) return sandboxFailure(result);
      return { ok: true, sandboxId: requestId };
    },
    async status(_env, account, { sandboxId }) {
      try {
        const status = await apiAdapter.status(adapterContext(), account, sandboxId);
        if (status === "starting" || status === "running") return { ok: true, exitCode: null };
        return { ok: true, exitCode: status === "ended" ? 0 : 1 };
      } catch (error) {
        return { ok: false, reason: "error", message: errorMessage(error) };
      }
    },
    async stop(_env, account, { sandboxId, reason }) {
      await apiAdapter.cancel(adapterContext(), account, sandboxId, reason ?? "job_taken");
    },
  };
}
