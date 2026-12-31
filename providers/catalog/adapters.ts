// Written by generate.ts from the folders with an adapter.ts: don't edit it by hand.
// The API alone imports this (@relayrunner/provider-catalog/adapters): adapters call providers'
// APIs, so they stay out of the dashboard's and site's bundles.
import type { ProviderAdapter } from "@relayrunner/provider-adapter";

import boat from "./boat/adapter.ts";
import groundbox from "./groundbox/adapter.ts";
import mock from "./mock/adapter.ts";
import pcplace from "./pcplace/adapter.ts";
import ubicloud from "./ubicloud/adapter.ts";

/** Each provider's adapter, by its folder's name: how RelayRunner starts compute there. */
export const ADAPTERS = {
  boat,
  groundbox,
  mock,
  pcplace,
  ubicloud,
} as const satisfies Record<string, ProviderAdapter<never>>;
export type AdapterId = keyof typeof ADAPTERS;
