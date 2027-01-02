// What each manifest in a provider's folder may hold. The JSON Schemas beside this file are written
// from these (`pnpm --filter @relayrunner/provider-catalog generate`), so an editor can check a
// manifest as it's typed, and catalog.test.ts checks every manifest against them.
import { z } from "zod";

const url = z.url();
const PLATFORM = z.enum(["linux", "arm", "windows", "windows-arm", "macos"]);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a day, like 2026-12-01");

/**
 * provider.json: who the provider is, and how RelayRunner routes to it by its labels (`routing`).
 * A provider RelayRunner only starts compute on, through its adapter.ts, leaves out `routing`.
 */
export const ProviderFile = z
  .object({
    $schema: z.string().optional(),
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string(),
    summary: z.string().describe("One line on what it is, shown under its name."),
    labels: z
      .string()
      .optional()
      .describe("How its labels look, e.g. `depot-*`. Needed with `routing`."),
    example: z.string().optional().describe("A runs-on value that asks for one of its runners."),
    setup: z
      .string()
      .optional()
      .describe("What to do before a job can run there, shown until it has been used."),
    dashboardUrl: url.optional(),
    docsUrl: url.optional(),
    hidden: z
      .boolean()
      .optional()
      .describe(
        "Starts Hidden: recognised by its labels but not offered until an operator makes it Live.",
      ),
    featured: z.boolean().optional(),
    cache: z
      .object({ text: z.string(), url })
      .strict()
      .optional()
      .describe("Where actions/cache goes on its runners, and its docs page that says so."),
    billedBySecond: z
      .object({
        exceptPlatforms: z
          .array(PLATFORM)
          .optional()
          .describe("Platforms whose jobs it still rounds up to the whole minute."),
        source: url.describe("The provider's page that says so."),
      })
      .strict()
      .optional()
      .describe(
        "Set when it bills a job's time by the second. Left out, each job counts as whole minutes, rounded up.",
      ),
    routing: z
      .object({
        labelPrefixes: z
          .array(z.string().min(1))
          .min(1)
          .describe("How its labels start. A prefix ending in `-` also matches the bare name."),
        appSlug: z
          .string()
          .describe(
            "A regular expression its GitHub App's slug matches, as installed apps list it.",
          ),
        skipsPublicRepos: z.boolean().optional(),
        skipsPersonalAccounts: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe(
        "How jobs reach its runners by label. Left out for a provider that only has an adapter.",
      ),
    billing: z
      .object({
        token: z.string(),
        tokenUrl: url,
        tokenHelp: z.string(),
        reads: z.string(),
        scopes: z.array(z.object({ scope: z.string(), for: z.string() }).strict()).optional(),
        githubOrganization: z.boolean().optional(),
        command: z.string().optional(),
        limitsOnly: z.boolean().optional(),
        oneJobWithoutKey: z.boolean().optional(),
        costOnly: z.boolean().optional(),
        monthTotals: z.boolean().optional(),
        options: z
          .array(
            z.union([
              z
                .object({
                  key: z.string(),
                  label: z.string(),
                  choices: z.array(z.object({ value: z.string(), label: z.string() }).strict()),
                })
                .strict(),
              z
                .object({
                  key: z.string(),
                  label: z.string(),
                  pattern: z
                    .string()
                    .describe("A regular expression; the value is its first group."),
                  placeholder: z.string(),
                })
                .strict(),
            ]),
          )
          .optional()
          .describe("Settings a connection takes besides the token."),
      })
      .strict()
      .optional()
      .describe("A read-only token a workspace can connect, so RelayRunner reads what was billed."),
  })
  .strict()
  .refine((provider) => !provider.routing || provider.labels !== undefined, {
    message: "A provider with `routing` says how its labels look in `labels`.",
    path: ["labels"],
  });

const SIZE_MAP = z
  .record(z.string().regex(/^\d+$/), z.string())
  .describe("vCPUs → the label that asks for that size. `{runId}` stands for the run's id.");

/** runners.json: every runner it sells, and the ones RelayRunner picks by size. */
export const RunnersManifest = z
  .object({
    $schema: z.string().optional(),
    source: url.optional(),
    note: z.string().optional().describe("Why the grid, auto sizes or quote are what they are."),
    grid: z
      .array(
        z
          .object({
            platform: z.enum([...PLATFORM.options, "gpu"]),
            variant: z.string().optional(),
            runners: z.array(
              z
                .object({
                  label: z.string(),
                  note: z.string().optional(),
                  size: z
                    .object({
                      vcpus: z.number().positive(),
                      memoryGb: z.number().positive().optional(),
                    })
                    .strict()
                    .optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .optional()
      .describe("The Machine prices grid on its provider page, one row per system."),
    sizes: z
      .record(
        z.string(),
        z.object({ vcpus: z.number().positive(), memoryGb: z.number().positive() }).strict(),
      )
      .optional()
      .describe("Runners named by size rather than vCPU count, and how big each is."),
    auto: z
      .partialRecord(z.enum([...PLATFORM.options, "macos-intel"]), SIZE_MAP)
      .describe("The label RelayRunner answers for each size when a job asks only for a shape."),
    quote: z
      .string()
      .optional()
      .describe("The 2 vCPU Linux runner its per-minute price is quoted for."),
    table: z
      .object({
        macos: z
          .string()
          .nullable()
          .optional()
          .describe("The macOS runner the hosted runners table shows, or null to leave it out."),
        unpriced: z
          .string()
          .optional()
          .describe("Why the hosted runners table can't price it per runner."),
      })
      .strict()
      .optional(),
  })
  .strict();

const decimal = z.string().regex(/^\d+(\.\d+)?$/, "a decimal string, like 0.0035");

/**
 * prices.json: our own copy of the provider's price file, in the version 2 format providers publish
 * (relayrunner.dev/schemas/runner-prices.json). RelayRunner prices leases and labels from it when
 * the provider publishes no version 2 file of its own. Each price also names the rate it is in the
 * price book (`rate`), and may say where it came from (`source`, `note`): only our copy has these,
 * and they're left out of the price file it stands for.
 */
export const PricesManifest = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(2),
    api: z
      .object({
        spec_version: z.string(),
        usage_final_within_seconds: z.number().int().positive().optional(),
        max_runtime_seconds: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    prices: z
      .array(
        z
          .object({
            rate: z.string().describe("The rate this price is in the price book."),
            item: z
              .enum(["machine", "cpu"])
              .describe("`machine`: a whole runner. `cpu`: one vCPU of a runner of any size."),
            basis: z.enum(["fixed", "allocated"]),
            unit: z.enum(["machine_minute", "machine_second", "vcpu_minute", "vcpu_second"]),
            price_usd: decimal.describe("USD for one `unit`."),
            shape: z
              .object({
                os: z.enum(["linux", "windows", "macos"]),
                arch: z.enum(["x64", "arm64"]),
                images: z.array(z.string()).optional(),
                cpus: z.number().positive().optional(),
                memory_gib: z.number().positive().optional(),
              })
              .strict(),
            labels: z.array(z.string()).optional(),
            tier: z.string().optional(),
            minimum_seconds: z.number().int().nonnegative().optional(),
            increment_seconds: z.number().int().positive().optional(),
            from: day.describe("The day it took effect: our copy dates every price."),
            source: url.optional(),
            note: z.string().optional(),
          })
          .strict()
          .refine((price) => price.item === "cpu" || price.shape.cpus !== undefined, {
            message: "A machine price names its machine's cpus.",
            path: ["shape", "cpus"],
          })
          .refine((price) => price.unit.startsWith(price.item === "cpu" ? "vcpu_" : "machine_"), {
            message:
              "A machine price is per machine_minute or machine_second, a cpu price per vcpu_.",
            path: ["unit"],
          }),
      )
      .min(1),
  })
  .strict();

const platform = z.enum(["x64", "arm", "mac", "win"]);

const Quotes = z
  .array(
    z
      .object({
        page: url.describe("The provider's own page that says it."),
        text: z.string().min(1).describe("Its words, copied exactly and kept to a sentence."),
      })
      .strict(),
  )
  .min(1)
  .describe("The provider's sentences that say so. Every number given has to be in one of them.");

/** One limit on a plan, as the provider publishes it for a customer's own account. */
const Cap = z
  .object({
    of: z
      .enum(["vcpus", "jobs", "jobHours", "jobVcpus", "hoursPerDay"])
      .describe(
        "`vcpus` and `jobs`: how many run at once. `jobHours`: the longest a job runs. `jobVcpus`: the biggest runner. `hoursPerDay`: run time a day.",
      ),
    max: z
      .number()
      .positive()
      .nullable()
      .describe("What a new account on the plan gets, or null when the provider says no limit."),
    past: z
      .enum(["wait", "refuse", "bill", "stop"])
      .optional()
      .describe(
        "What happens past it: the job waits, is refused, runs at an extra charge, or is stopped. Left out when the provider doesn't say.",
      ),
    higher: z
      .array(
        z
          .object({
            max: z.number().positive(),
            when: z.string().describe("How an account gets it, such as `after a $50 top-up`."),
          })
          .strict(),
      )
      .min(1)
      .optional()
      .describe("The bigger numbers an account on the same plan can reach, lowest first."),
    platforms: z
      .array(platform)
      .min(1)
      .optional()
      .describe("The systems it covers, when not every one."),
    quotes: Quotes,
  })
  .strict()
  .refine((cap) => cap.max !== null || (cap.past === undefined && cap.higher === undefined), {
    message: "No limit (`max: null`) has nothing past it and nothing higher.",
  })
  .refine(
    ({ max, higher = [] }) =>
      higher.every((step, i) => step.max > (i ? higher[i - 1]!.max : (max ?? 0))),
    { message: "`higher` goes up from `max`.", path: ["higher"] },
  );

/**
 * What a plan includes that pays for jobs before the provider bills: minutes, or a dollar credit,
 * each month or once. The Overview takes the monthly ones off jobs' list price, the month's first
 * jobs first.
 */
const Allowance = z
  .object({
    minutes: z.number().positive().optional(),
    usd: z.number().positive().optional().describe("A dollar credit, used at jobs' list price."),
    unit: z
      .enum(["minute", "vcpu", "price"])
      .optional()
      .describe(
        "How a job uses the minutes: `minute`, one per minute of job time; `vcpu`, 2 vCPU minutes, so a 4 vCPU minute uses 2; `price`, in proportion to its price, at the 2 vCPU Linux runner's.",
      ),
    platforms: z
      .array(platform)
      .optional()
      .describe("The systems it covers, when not every one. Jobs on others don't use it."),
    multipliers: z
      .partialRecord(platform, z.number().positive())
      .optional()
      .describe(
        "Systems whose minutes use it faster than `unit` counts, and by how much: `win: 2` for a Windows minute that uses twice its 2 vCPU minutes.",
      ),
    every: z
      .enum(["month", "once"])
      .optional()
      .describe("Whether it comes back each month or is given once. Left out, each month."),
    card: z.boolean().optional().describe("Whether an account needs a card to get it."),
    for: z.string().optional().describe("Who gets it, when not everyone on the plan."),
    past: z
      .enum(["wait", "refuse", "bill"])
      .optional()
      .describe(
        "What happens to jobs once it's used up, for an account that has added no other money. Left out when the provider doesn't say.",
      ),
    quotes: Quotes.optional(),
  })
  .strict()
  .refine((a) => (a.minutes === undefined) !== (a.usd === undefined), {
    message: "Give `minutes` or `usd`, not both.",
  })
  .refine((a) => (a.minutes === undefined) === (a.unit === undefined), {
    message: "Give `unit` with `minutes`, and only then.",
  });

/** plans.json: the plans it sells for GitHub Actions. */
export const PlansManifest = z
  .object({
    $schema: z.string().optional(),
    plans: z
      .array(
        z
          .object({
            name: z.string(),
            feeUsd: z.number().nonnegative().nullable().optional(),
            included: z.string(),
            allowances: z
              .array(Allowance)
              .optional()
              .describe(
                "`included` as numbers, for what RelayRunner counts. Several when systems have their own.",
              ),
            caps: z
              .array(Cap)
              .min(1)
              .optional()
              .describe("The plan's limits as numbers. Its card's limits are written from these."),
            limits: z
              .string()
              .optional()
              .describe("The limits `caps` doesn't hold, in words, such as repos or seats."),
            trial: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .describe("Cheapest first. The first is the one the list shows."),
    limitsLabel: z.string().optional(),
    note: z.string().optional(),
    platforms: z.array(platform),
    connectUrl: url.optional(),
    perMinute: z.number().positive().optional(),
    free: z.string().optional(),
    trialDays: z.number().int().positive().optional(),
    source: url,
    checked: day,
  })
  .strict();

export const MANIFESTS = {
  "provider.json": ProviderFile,
  "runners.json": RunnersManifest,
  "prices.json": PricesManifest,
  "plans.json": PlansManifest,
} as const;

export type ProviderFile = z.infer<typeof ProviderFile>;
/** A runner cloud's provider.json: one with `routing`, as every provider in CATALOG has. */
export type ProviderManifest = ProviderFile & Required<Pick<ProviderFile, "labels" | "routing">>;
export type RunnersManifest = z.infer<typeof RunnersManifest>;
export type PricesManifest = z.infer<typeof PricesManifest>;
export type PlansManifest = z.infer<typeof PlansManifest>;
