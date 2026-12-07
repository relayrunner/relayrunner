// PROTOTYPE: sample data for the provider console (/provider/*). Nothing here talks to the API yet;
// each page keeps its own state so the flows can be clicked through in the dev preview.

// --- Pricing ----------------------------------------------------------------------------------

export type PriceRow = { rate: string; per: "runner" | "vcpu"; usd: string; from?: string };

export const PRICE_URL = "https://groundbox.dev/.well-known/runner-prices.json";

export const PRICES: PriceRow[] = [
  { rate: "groundbox-2vcpu", per: "runner", usd: "0.003" },
  { rate: "groundbox-4vcpu", per: "runner", usd: "0.006" },
  { rate: "groundbox-8vcpu", per: "runner", usd: "0.011" },
  { rate: "groundbox-16vcpu", per: "runner", usd: "0.021" },
  { rate: "groundbox-flex-4vcpu", per: "runner", usd: "0.003" },
  { rate: "groundbox-4vcpu-arm", per: "runner", usd: "0.005" },
  { rate: "macos", per: "runner", usd: "0.062" },
];

/** A change the last read found that waits for a person, since it's more than 2x. */
export const HELD = [
  { rate: "groundbox-windows-4vcpu", usd: "0.024", was: "0.010", from: "2026-12-15" },
];

export const READS = [
  { at: Date.now() - 3 * 3_600_000, ok: true, note: "7 prices, no changes" },
  { at: Date.now() - 27 * 3_600_000, ok: true, note: "7 prices, 1 held for review" },
  { at: Date.now() - 51 * 3_600_000, ok: false, note: "HTTP 404 from groundbox.dev" },
  { at: Date.now() - 75 * 3_600_000, ok: true, note: "6 prices, groundbox-4vcpu-arm added" },
];

export const priceFileExample = (rows: PriceRow[]) =>
  JSON.stringify(
    {
      $schema: "https://relayrunner.app/schemas/runner-prices.json",
      version: 1,
      prices: rows.slice(0, 3).map(({ rate, per, usd, from }) => ({
        rate,
        per,
        usd_per_minute: usd,
        ...(from ? { from } : {}),
      })),
    },
    null,
    2,
  );

// --- Webhooks ---------------------------------------------------------------------------------

export const EVENTS = [
  {
    id: "runner.requested",
    title: "Runner requested",
    detail: "A job needs a runner. Carries the JIT config to start it with. Answer 2xx within 10s.",
    required: true,
  },
] as const;

export type EventId = (typeof EVENTS)[number]["id"];

export type Delivery = {
  id: string;
  event: EventId;
  at: number;
  status: number | null;
  ms: number | null;
  job?: string;
};

const at = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;

export const DELIVERIES: Delivery[] = [
  {
    id: "dlv_9f2a",
    event: "runner.requested",
    at: at(1),
    status: 202,
    ms: 184,
    job: "acme/api · test (ubuntu)",
  },
  {
    id: "dlv_9f28",
    event: "runner.requested",
    at: at(2),
    status: 202,
    ms: 203,
    job: "acme/api · lint",
  },
  {
    id: "dlv_9f25",
    event: "runner.requested",
    at: at(9),
    status: 503,
    ms: 10_000,
    job: "lumen/web · e2e",
  },
  {
    id: "dlv_9f24",
    event: "runner.requested",
    at: at(9),
    status: 202,
    ms: 241,
    job: "lumen/web · build",
  },
  {
    id: "dlv_9f22",
    event: "runner.requested",
    at: at(21),
    status: 202,
    ms: 176,
    job: "acme/cli · release",
  },
];

export const samplePayload = (delivery: Delivery) =>
  JSON.stringify(
    {
      id: `evt_${delivery.id.slice(4)}`,
      type: delivery.event,
      created: new Date(delivery.at).toISOString(),
      data:
        delivery.event === "runner.requested"
          ? {
              request_id: "req_01JF8Q4Z1",
              label: "groundbox-4vcpu",
              repository: "acme/api",
              workflow_job_id: 31_884_120_552,
              jit_config:
                "eyJ1cmwiOiJodHRwczovL2dpdGh1Yi5jb20vYWNtZSIsIm5hbWUiOiJncm91bmRib3gtNHZjcHUt…",
              expires_at: new Date(delivery.at + 10 * 60_000).toISOString(),
            }
          : {
              request_id: "req_01JF8Q4Z1",
              repository: delivery.job?.split(" · ")[0] ?? "acme/api",
              ...(delivery.event === "job.completed"
                ? { conclusion: "success", billed_minutes: 6 }
                : {}),
            },
    },
    null,
    2,
  );
