import type { HostedProviderId } from "@relayrunner/providers";
import { beam } from "./beam.ts";
import type { ProviderLimits } from "./types.ts";

/** The providers whose connection tells the Router about the account's limits. */
export const PROVIDER_LIMITS: Partial<Record<HostedProviderId, ProviderLimits<unknown>>> = {
  beam,
};
