import type { BillingProviderId } from "@relayrunner/providers";
import { avrea } from "./avrea.ts";
import { bead } from "./bead.ts";
import { beam } from "./beam.ts";
import { blacksmith } from "./blacksmith.ts";
import { boat } from "./boat.ts";
import { depot } from "./depot.ts";
import { groundbox } from "./groundbox.ts";
import { jog } from "./jog.ts";
import { namespace } from "./namespace.ts";
import { quietrobot } from "./quietrobot.ts";
import { runloft } from "./runloft.ts";
import type { BillingAdapter } from "./types.ts";
import { ubicloud } from "./ubicloud.ts";
import { warpbuild } from "./warpbuild.ts";

export const ADAPTERS: Record<BillingProviderId, BillingAdapter> = {
  avrea,
  bead,
  beam,
  blacksmith,
  boat,
  depot,
  groundbox,
  jog,
  namespace,
  quietrobot,
  runloft,
  ubicloud,
  warpbuild,
};

export {
  type AdapterContext,
  type DailyUsage,
  type JobUsage,
  ProviderAuthError,
  ProviderBusyError,
  type Usage,
  type UsageWindow,
} from "./types.ts";
