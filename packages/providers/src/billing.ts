// Providers a workspace can connect with a read-only API token, so RelayRunner reads what they
// actually billed instead of estimating it from job times. The API's adapters
// (apps/api/src/providers/connections/billing) and the dashboard's provider pages share this list.

import { BILLING_IDS, type BillingId, CATALOG } from "@relayrunner/provider-catalog";

export type BillingProviderId = BillingId;

/** In alphabetical order. */
export const BILLING_PROVIDER_IDS: readonly BillingProviderId[] = [...BILLING_IDS].sort();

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
   * token is made. The provider page lists them by the token field.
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
  /** The Router sends one job at a time there until a working key shows the account can run more. */
  oneJobWithoutKey?: boolean;
  /** The synced jobs carry what they cost but not how long they ran, so the card names no minutes. */
  costOnly?: boolean;
  /**
   * The provider reports a month's total, not each job: the card shows this month's minutes and
   * spend instead of the last 30 days' jobs.
   */
  monthTotals?: boolean;
}

// A provider.json writes a typed option's pattern as a string.
function billingInfo(id: BillingProviderId): BillingProviderInfo {
  const info = CATALOG[id].provider.billing!;
  if (!info.options) return info as BillingProviderInfo;
  return {
    ...info,
    options: info.options.map((option) =>
      "pattern" in option ? { ...option, pattern: new RegExp(option.pattern) } : option,
    ),
  };
}

/** Each choice option's first choice, as a provider's defaults. Typed options have none. */
export const BILLING_PROVIDERS = Object.fromEntries(
  BILLING_PROVIDER_IDS.map((id) => [id, billingInfo(id)]),
) as Record<BillingProviderId, BillingProviderInfo>;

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
