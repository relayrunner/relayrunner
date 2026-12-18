// What Provider API v1 says, as data the rules check against. The contract is the API reference
// (providers/api/provider-api-v1.openapi.json, rendered at DOCS); keep the two in step. Each rule's
// doc is an anchor on that page.
import { randomBytes, randomInt } from "node:crypto";

export const DOCS = "https://relayrunner.dev/docs/providers/api";
export const PRICE_FILE_PATH = "/.well-known/runner-prices.json";

/** A quantity or price: no sign, no exponent, at most 12 decimals. */
export const DECIMAL = /^\d+(\.\d{1,12})?$/;
export const LEASE_ID = /^lse-[0-9a-hjkmnp-tv-z]{26}$/;
export const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Each error code and the HTTP status it travels with. The set is closed in v1. */
export const ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  quota_exceeded: 402,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unsupported: 422,
  rate_limited: 429,
  provider_error: 500,
  unavailable: 503,
  timeout: 504,
};
export const OUTCOMES = ["failed", "unknown"];

export const LEASE_STATUSES = ["starting", "running", "ended", "cancelled", "failed"];
export const TERMINAL = ["ended", "cancelled", "failed"];
export const USAGE_STATUSES = ["accruing", "final"];
// Open in v1 (a minor version can add values), so an unknown one is a warning, not a failure.
export const END_REASONS = ["completed", "max_runtime", "cancelled", "expired", "error"];
export const UNITS = [
  "machine_minute",
  "machine_second",
  "vcpu_minute",
  "vcpu_second",
  "gib_minute",
  "gib_second",
  "gib_month",
  "gb",
  "each",
  "month",
];
/** Seconds one unit stands for, for the units a usage line's quantity can be bounded in. */
export const UNIT_SECONDS: Record<string, number> = {
  machine_minute: 60,
  machine_second: 1,
  vcpu_minute: 60,
  vcpu_second: 1,
  gib_minute: 60,
  gib_second: 1,
};

// What RelayRunner routes in v1, and the caps on a routed price's terms.
export const ROUTED_ITEMS: Record<string, string[]> = {
  machine: ["machine_minute", "machine_second"],
  cpu: ["vcpu_minute", "vcpu_second"],
};
export const ROUTED_MINIMUM_SECONDS = 300;
export const ROUTED_INCREMENT_SECONDS = 60;
export const FINAL_WITHIN_DEFAULT_SECONDS = 3600;
export const FINAL_WITHIN_CEILING_SECONDS = 86_400;

/** How long a start may take to answer, and a runner to show online in GitHub after it. */
export const START_BUDGET_MS = 10_000;
export const ONLINE_BUDGET_MS = 3 * 60_000;

const ULID = "0123456789abcdefghjkmnpqrstvwxyz";
export const newLeaseId = () =>
  `lse-${Array.from({ length: 26 }, () => ULID[randomInt(32)]).join("")}`;
export const newCustomer = () => `cus-${randomBytes(12).toString("hex")}`;

/** `seconds` rounded up to a whole number of `increment`s. */
export const roundUp = (seconds: number, increment: number) =>
  Math.ceil(seconds / Math.max(1, increment)) * Math.max(1, increment);

/**
 * The billable bound B, in seconds, for a lease accepted at `acceptedAt` whose job ended (or which
 * RelayRunner first cancelled) at `endRef`: quantity ≤ allocated × B.
 */
export function billableBound(
  acceptedAt: number,
  endRef: number,
  terms: { minimumSeconds: number; incrementSeconds: number },
  maxRuntimeSeconds: number,
) {
  const t = Math.max(0, (endRef - acceptedAt) / 1000);
  return Math.min(
    roundUp(Math.max(terms.minimumSeconds, t + 120), terms.incrementSeconds),
    roundUp(maxRuntimeSeconds, terms.incrementSeconds),
  );
}
