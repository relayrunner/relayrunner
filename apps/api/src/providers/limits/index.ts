import type { HostedProviderId } from "@relayrunner/providers";
import { avrea } from "./avrea.ts";
import { bead } from "./bead.ts";
import { beam } from "./beam.ts";
import { boat } from "./boat.ts";
import { groundbox } from "./groundbox.ts";
import { jog } from "./jog.ts";
import { quietrobot } from "./quietrobot.ts";
import { runloft } from "./runloft.ts";
import type { ProviderLimits } from "./types.ts";

/** The providers whose connection tells the Router about the account's limits. */
export const PROVIDER_LIMITS: Partial<Record<HostedProviderId, ProviderLimits<unknown>>> = {
  avrea,
  bead,
  beam,
  boat,
  groundbox,
  jog,
  quietrobot,
  runloft,
};
