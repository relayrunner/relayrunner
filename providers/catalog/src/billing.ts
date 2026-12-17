// Providers a workspace can connect with a read-only API token, so RelayRunner reads what they
// actually billed instead of estimating it from job times. The API's adapters
// (apps/api/src/providers/connections/billing) and the dashboard's Settings → Providers page share this list.

import type { ProviderId } from "./index.ts";

export const BILLING_PROVIDER_IDS = [
  "avrea",
  "blacksmith",
  "boat",
  "depot",
  "groundbox",
  "jog",
  "namespace",
  "ubicloud",
  "warpbuild",
] as const satisfies readonly ProviderId[];

export type BillingProviderId = (typeof BILLING_PROVIDER_IDS)[number];

export const isBillingProvider = (id: string): id is BillingProviderId =>
  (BILLING_PROVIDER_IDS as readonly string[]).includes(id);

/** A setting a connection takes besides the token: one of a few choices, or a typed value. */
export type BillingOption = {
  key: string;
  label: string;
} & (
  | { choices: readonly { value: string; label: string }[] }
  | {
      /** Required. The value is the pattern's first group, so a pasted URL can carry it. */
      pattern: RegExp;
      placeholder: string;
    }
);

export interface BillingProviderInfo {
  /** What kind of token to paste, in the provider's own words. */
  token: string;
  /** Where to make one. */
  tokenUrl: string;
  /** How to make one, in a sentence. */
  tokenHelp: string;
  /** What RelayRunner reads with it. */
  reads: string;
  /**
   * The scopes the token needs, each with what it's for, when the provider asks for them as the
   * token is made. Settings › Providers lists them by the token field.
   */
  scopes?: readonly { scope: string; for: string }[];
  options?: readonly BillingOption[];
  /**
   * The provider account is a GitHub organization: a connection is for the workspace's own, and a
   * token for any other is refused.
   */
  githubOrganization?: boolean;
  /** A terminal command that makes the token and connects it, offered before pasting one. */
  command?: string;
  /** The connection only reads the plan's limits for the Router, so it syncs no usage. */
  limitsOnly?: boolean;
  /** The synced jobs carry what they cost but not how long they ran, so the card names no minutes. */
  costOnly?: boolean;
  /**
   * The provider reports a month's total, not each job: the card shows this month's minutes and
   * spend instead of the last 30 days' jobs.
   */
  monthTotals?: boolean;
}

export const BILLING_PROVIDERS: Record<BillingProviderId, BillingProviderInfo> = {
  avrea: {
    token: "Service token",
    tokenUrl: "https://console.avrea.com",
    tokenHelp:
      "As a billing admin, run `avr service-token create --name relayrunner --billing-usage`, or make an organization access token in Avrea's console with only the billing usage grant, and paste it. It starts with `avt_`.",
    scopes: [{ scope: "billing_usage", for: "your usage and cost this billing period" }],
    reads:
      "Avrea's own bill for this billing period so far: runner minutes and what they cost after the free tier and credits.",
    monthTotals: true,
  },
  blacksmith: {
    token: "Organization token",
    tokenUrl: "https://docs.blacksmith.sh/blacksmith-cli/overview",
    tokenHelp:
      "As a Blacksmith org admin, run `blacksmith org-token create`, approve it for this workspace's GitHub organization, and paste the token it prints.",
    command: "npx relayrunner blacksmith connect",
    reads: "Billable minutes and cost per day, and each job's billable minutes.",
    githubOrganization: true,
  },
  boat: {
    token: "API key",
    tokenUrl: "https://docs.boat.dev/api-keys",
    tokenHelp:
      "Create a Boat API key allowed only the account.read action, and paste it. It starts with boat_.",
    reads:
      "How many job starts your plan has left this hour and day, so jobs go to the next step in your runner order when Boat has none left.",
    limitsOnly: true,
  },
  depot: {
    token: "Organization token",
    tokenUrl: "https://depot.dev/orgs/_/settings",
    tokenHelp: "Create an organization token in your Depot organization settings.",
    reads: "Billable and queue time for each job.",
  },
  groundbox: {
    token: "API key",
    tokenUrl: "https://app.groundbox.dev",
    tokenHelp:
      "In Groundbox's dashboard, create an API key with only these two scopes, and paste it. It starts with `gbx_`.",
    scopes: [
      { scope: "account:read", for: "your plan, minutes used this month and any holds" },
      { scope: "billing:read", for: "what each job cost and your spend, synced hourly" },
    ],
    reads:
      "Your Groundbox usage from Groundbox's own billing: minutes used this month, what each job cost, your spend, and whether Groundbox is holding jobs.",
    costOnly: true,
  },
  jog: {
    token: "API token",
    tokenUrl: "https://usejog.com/account",
    tokenHelp:
      "As an owner of this workspace's account on Jog, open the account's API page, create a token, and paste it. It starts with jog_pat_. Only an owner's token can read billing.",
    reads:
      "What Jog charged each day, each job's billed time, and your credit and free minutes left. When your Jog credit runs out, jobs go to the next step in your runner order instead of failing.",
    githubOrganization: true,
  },
  namespace: {
    token: "Revokable token",
    tokenUrl: "https://namespace.so/docs/reference/cli/token-create",
    tokenHelp: "Run `nsc token create` and paste the token it prints.",
    reads: "Unit minutes per day, and how long each job's instance ran.",
    options: [
      {
        key: "region",
        label: "Region",
        choices: [
          { value: "us", label: "US" },
          { value: "eu", label: "EU" },
        ],
      },
    ],
  },
  ubicloud: {
    token: "Personal access token",
    tokenUrl: "https://www.ubicloud.com/docs/api-reference/overview#authentication",
    tokenHelp:
      "On your Ubicloud project's Tokens page, create a personal access token and paste it. For the project ID, paste the project's console URL or its ID (it starts with pj). The token needs to see billing, which Admin can by default.",
    reads:
      "Ubicloud's own invoice for this month so far: runner minutes and what they cost, including the monthly credit and premium runners.",
    options: [
      {
        key: "project",
        label: "Project ID",
        pattern: /(?:^|\/project\/)(pj[0-9a-hj-km-np-tv-z]{24})(?:$|[/?#])/,
        placeholder: "pj…",
      },
    ],
    monthTotals: true,
  },
  warpbuild: {
    token: "API key",
    tokenUrl: "https://app.warpbuild.com",
    tokenHelp: "Create an API key with the ci scope in your WarpBuild dashboard.",
    reads: "What each job cost, and daily spend.",
  },
};

/** Each choice option's first choice, as a provider's defaults. Typed options have none. */
export function defaultBillingOptions(id: BillingProviderId): Record<string, string> {
  return Object.fromEntries(
    (BILLING_PROVIDERS[id].options ?? []).flatMap((option) =>
      "choices" in option ? [[option.key, option.choices[0]!.value]] : [],
    ),
  );
}

/**
 * The value a typed option takes from what someone entered, or null when it doesn't fit. A choice
 * option takes only one of its choices.
 */
export function billingOptionValue(option: BillingOption, raw: string): string | null {
  if ("choices" in option) return option.choices.some((c) => c.value === raw) ? raw : null;
  const match = option.pattern.exec(raw.trim());
  return match?.[1] ?? null;
}
