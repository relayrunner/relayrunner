// Every sandbox provider's adapter, by id (src/sandboxes/adapter.ts).
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { SandboxAdapter } from "./adapter.ts";
import { modalAdapter } from "./modal.ts";
import { providerApiAdapter } from "./provider-api.ts";

// oxlint-disable-next-line typescript/no-explicit-any -- each adapter has its own account type
const SANDBOX_ADAPTERS: Record<SandboxProviderId, SandboxAdapter<any>> = {
  modal: modalAdapter,
  mock: providerApiAdapter("mock"),
};

/** A provider's adapter. Its account type is only known inside the adapter. */
export const sandboxAdapter = (id: SandboxProviderId) =>
  SANDBOX_ADAPTERS[id] as SandboxAdapter<unknown>;
