// How much of a provider an account's jobs use, for steps with a `maxRunning`
// (packages/runner-order). Hosted providers cap an account's jobs or vCPUs at once and queue the
// rest, without saying how full they are, so the Router counts the account's unfinished jobs there
// and compares them with the limit the step sets.

import type { ProviderRoom, RunningLimit } from "@relayrunner/activity";
import {
  type HostedProviderId,
  isProviderLabel,
  type PriceBook,
  runnerSize,
} from "@relayrunner/providers";
import type { RunningMax } from "@relayrunner/runner-order";
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { Recent } from "../recent.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { environmentFor } from "../reports/environments.ts";
import { exceedsAccount } from "./routing.ts";
import { sharesLimits } from "./provider-backlog.ts";

// A job that never says it finished stops counting this long after it was first seen. The sweep in
// src/ingest/unfinished-jobs.ts usually closes it within about an hour, by asking GitHub.
const OLDEST_MS = 6 * 60 * 60_000;
// How long a routed job keeps its place before GitHub says it queued it. The relay has to finish
// first, and the job may never come (its run was canceled).
export const HOLD_MS = 2 * 60_000;
// How long a pick reuses the account's unfinished jobs. Short, since room frees up as jobs finish;
// the jobs sent meanwhile are held.
const SEEN_TTL_MS = 5_000;
// How long it reuses the sizes Namespace's connection reported for its runner profiles.
const BOOK_TTL_MS = 60_000;
const HOLDS_KEY = "running-holds";
// The statuses of a job that takes up room or is in line for it. One held back by an approval or a
// concurrency group ('waiting', 'pending', 'requested') does neither.
export const OCCUPYING_STATUSES = ["queued", "in_progress"];
// What a job counts as when its label doesn't say its size: the smallest runner most providers sell.
const UNKNOWN_VCPUS = 2;

/** A job GitHub (or the provider) told us about, by its label. `done` once it finished. */
export interface SeenJob {
  runId: number;
  label: string;
  seenAt: number;
  done: boolean;
}

/** A job the Router sent somewhere that GitHub may not have queued yet. */
export interface RunningHold {
  runId: number;
  label: string;
  at: number;
}

/**
 * The installation's jobs that count toward a `maxRunning`: every stored one that hasn't finished,
 * whether it's queued or running, except those held back by an approval or a concurrency group. Ones that finished in the
 * last HOLD_MS come too, as `done`, to settle their holds.
 */
export async function seenJobs(db: Db, installationId: number, now: number): Promise<SeenJob[]> {
  const t = schema.jobTiming;
  const j = schema.workflowJob;
  const columns = { runId: t.runId, labels: t.labels, seenAt: t.createdAt };
  const [open, finished] = await Promise.all([
    db
      .select(columns)
      .from(t)
      .leftJoin(j, eq(j.id, t.id))
      .where(
        and(
          eq(t.installationId, installationId),
          isNull(t.completedAt),
          gte(t.createdAt, new Date(now - OLDEST_MS)),
          or(isNull(j.status), inArray(j.status, OCCUPYING_STATUSES)),
        ),
      ),
    db
      .select(columns)
      .from(t)
      .where(
        and(eq(t.installationId, installationId), gte(t.completedAt, new Date(now - HOLD_MS))),
      ),
  ]);
  const seen = (rows: typeof open, done: boolean) =>
    rows.flatMap(({ runId, labels, seenAt }) =>
      labels.length === 1 ? [{ runId, label: labels[0], seenAt: seenAt.getTime(), done }] : [],
    );
  return [...seen(open, false), ...seen(finished, true)];
}

/** The holds whose job GitHub hasn't told us about: each seen job settles one hold of its run and label. */
export function openHolds(holds: RunningHold[], jobs: SeenJob[], now: number): RunningHold[] {
  const unused = new Set(jobs);
  return holds
    .filter((hold) => now - hold.at < HOLD_MS)
    .toSorted((a, b) => b.at - a.at) // Newest first: fewer jobs came after it.
    .filter((hold) => {
      for (const job of unused)
        if (job.runId === hold.runId && job.label === hold.label && job.seenAt >= hold.at) {
          unused.delete(job);
          return false;
        }
      return true;
    });
}

// GitHub's standard macOS runners have 3 vCPU (Apple silicon) or 4 (Intel); the larger ones say so.
function gitHubMacVcpus(label: string): number | undefined {
  if (!/^(macos|xcode)-/.test(label)) return undefined;
  if (label.endsWith("-xlarge")) return runnerSize("github", "macos-xl")?.vcpus;
  if (label.endsWith("-large")) return runnerSize("github", "macos-l")?.vcpus;
  return label.endsWith("-intel") ? 4 : 3;
}

/** A label's vCPUs on a provider. `shapeOf` knows labels that don't say, such as a Namespace profile. */
export function labelVcpus(
  key: HostedProviderId | "github",
  label: string,
  shapeOf?: PriceBook["shapeOf"],
): number {
  const lower = label.toLowerCase();
  return (
    shapeOf?.(key, label)?.vcpus ??
    (key === "github" ? gitHubMacVcpus(lower) : undefined) ??
    environmentFor([lower], null, null).size?.vcpus ??
    UNKNOWN_VCPUS
  );
}

/**
 * What stops a job on `label` from fitting under a step's `maxRunning`, or null when it fits.
 * `labels` are the account's unfinished jobs' and holds', and `counted` is what's in use besides.
 */
export function runningLimitOn(
  labels: string[],
  key: HostedProviderId | "github",
  label: string,
  { limit, unit }: RunningMax,
  shapeOf?: PriceBook["shapeOf"],
  counted = 0,
): RunningLimit | null {
  const amount = (of: string) => (unit === "jobs" ? 1 : labelVcpus(key, of, shapeOf));
  const jobs = new Map<string, number>();
  for (const other of labels) jobs.set(other, (jobs.get(other) ?? 0) + 1);
  let used = counted;
  for (const [other, count] of jobs)
    if (sharesLimits(key, label, other)) used += count * amount(other);
  const needs = amount(label);
  return used + needs > limit ? { used, needs, limit, unit } : null;
}

/** Room a provider account has, as its limits say (src/providers/limits). */
export type AccountRoom =
  /** `used` is what the provider says is in use. Left out, the Router counts the account's jobs. */
  | (RunningMax & {
      used?: number;
      /** It only covers some repos, so the Router can't count its use and drops it with an old reading. */
      someRepos?: true;
      /** Our guess rather than the provider's word, so a skip doesn't call it the provider's limit. */
      assumed?: true;
    })
  | {
      unit: "usd";
      freeUsd: number;
      /** `freeUsd` and what's set aside for running jobs, when a job that needs more never starts. */
      totalUsd?: number;
      /** What the provider sets aside to start a job on `label`. */
      needsUsd(label: string): number;
    };

/** Why a job doesn't fit, as the step's skip says it. */
export type NoRoom =
  | { reason: "running_limit"; running: RunningLimit }
  | { reason: "provider_full"; room: ProviderRoom };

/** One limit a job has to fit under, given the labels of the jobs sent since `seen` was read. */
export interface RoomCheck {
  seen: SeenJob[];
  limitOn: (held: string[]) => NoRoom | null;
}

/** The account's jobs, as the Router counts them for limits no provider says the use of. */
export interface CountedJobs {
  seen: SeenJob[];
  shapeOf?: PriceBook["shapeOf"];
}

/** A step's own `maxRunning`, by the Router's count. */
export function stepCheck(
  key: HostedProviderId | "github",
  label: string,
  max: RunningMax,
  jobs: CountedJobs,
): RoomCheck {
  const using = unfinished(jobs);
  return {
    seen: jobs.seen,
    limitOn: (held) => {
      const running = runningLimitOn([...using, ...held], key, label, max, jobs.shapeOf);
      return running && { reason: "running_limit", running };
    },
  };
}

/**
 * The room a provider account has. `seen` are the jobs its reading counts, and `jobs` the Router's
 * own count, for a room that doesn't say its use. Null when that count is missing.
 */
export function accountCheck(
  key: HostedProviderId,
  label: string,
  room: AccountRoom,
  seen: SeenJob[],
  jobs: CountedJobs | null,
): RoomCheck | null {
  if (room.unit === "usd")
    return {
      seen,
      limitOn: (held) => {
        const full = creditLimitOn(held, key, label, room);
        return full && { reason: "provider_full", room: full };
      },
    };
  const { used, assumed, someRepos: _, ...max } = room;
  if (used === undefined && !jobs) return null;
  const using = used === undefined ? unfinished(jobs!) : [];
  return {
    seen: used === undefined ? jobs!.seen : seen,
    limitOn: (held) => {
      const running = runningLimitOn([...using, ...held], key, label, max, jobs?.shapeOf, used);
      return (
        running && {
          reason: "running_limit",
          running: assumed ? running : { ...running, plan: true },
        }
      );
    },
  };
}

const unfinished = ({ seen }: CountedJobs) =>
  seen.flatMap((each) => (each.done ? [] : [each.label]));

function creditLimitOn(
  held: string[],
  key: HostedProviderId,
  label: string,
  { freeUsd: free, totalUsd, needsUsd: reserve }: Extract<AccountRoom, { unit: "usd" }>,
): ProviderRoom | null {
  const needsUsd = reserve(label);
  if (!needsUsd) return null;
  const ahead = held
    .filter((other) => isProviderLabel(key, other))
    .reduce((sum, other) => sum + reserve(other), 0);
  const freeUsd = Math.max(0, free - ahead);
  // Rounded, so adding up decimals can't leave a job a fraction of a cent short.
  if (Math.round((freeUsd - needsUsd) * 1e6) >= 0) return null;
  return { cause: "credit", needsUsd, freeUsd, ...(totalUsd !== undefined && { totalUsd }) };
}

/**
 * The room a workspace's picks take up under its steps' `maxRunning`. Picks run side by side while
 * they wait for D1 or GitHub, so `place` holds a place for a job that fits, and `settle` ends the
 * pick's hold or leaves one on the label the job went to until GitHub queues it. The holds are
 * stored too once a step has asked for them, since the Router can be evicted in between.
 */
export class RunningRoom {
  // By pick, so a pick never counts its own.
  private holds = new Map<string, RunningHold>();
  private loaded: Promise<void> | undefined;
  // A workspace has one installation, so one GitHub account.
  private seen = new Recent<number, SeenJob[]>(1);
  private book = new Recent<string, PriceBook>(1);

  constructor(private storage: Pick<DurableObjectStorage, "get" | "put">) {}

  /** The account's jobs, with the sizes of labels only a connection knows when `sized`. */
  async count(
    db: Db,
    { workspaceId, installationId }: { workspaceId: string; installationId: number },
    key: HostedProviderId | "github",
    sized: boolean,
  ): Promise<CountedJobs> {
    const [seen, book] = await Promise.all([
      this.seen.get(installationId, SEEN_TTL_MS, () => seenJobs(db, installationId, Date.now())),
      // Only Namespace has labels whose size its connection knows.
      sized && key === "namespace"
        ? this.book.get(workspaceId, BOOK_TTL_MS, () => loadWorkspacePriceBook(db, { workspaceId }))
        : null,
      this.load(),
    ]);
    return { seen, shapeOf: book?.shapeOf };
  }

  /**
   * Holds a place for a pick's job on `label`, unless one of the checks says what stops it. Each is
   * given the labels of the jobs other picks sent somewhere that aren't among its `seen` ones yet.
   * They're all asked before the place is held, and nothing in here waits, so no other pick can count
   * the same room in between. `load` the stored holds first.
   */
  place(pick: string, runId: number, label: string, checks: RoomCheck[]): NoRoom | null {
    const now = Date.now();
    const others = [...this.holds].flatMap(([id, hold]) => (id === pick ? [] : [hold]));
    let first: NoRoom | null = null;
    for (const { seen, limitOn } of checks) {
      const full = limitOn(openHolds(others, seen, now).map((hold) => hold.label));
      // A later limit can rule the job out entirely even if the first would only queue it.
      if (full && exceedsAccount(full)) return full;
      first ??= full;
    }
    if (first) return first;
    this.holds.set(pick, { runId, label, at: now });
    return null;
  }

  /** Gives back the place a pick held on a step that then passed the job on for another reason. */
  release(pick: string) {
    this.holds.delete(pick);
  }

  /** A pick interrupted after settle but before saving its answer will walk the order again. */
  async undo(pick: string) {
    await this.load();
    if (this.holds.delete(pick)) await this.storage.put(HOLDS_KEY, this.holds);
  }

  /** Ends a pick: `label` is the provider's label its job went to, or null when it went elsewhere. */
  async settle(pick: string, runId: number, label: string | null) {
    const now = Date.now();
    this.holds.delete(pick);
    for (const [id, hold] of this.holds) if (now - hold.at >= HOLD_MS) this.holds.delete(id);
    if (!label) return;
    this.holds.set(pick, { runId, label, at: now });
    if (this.loaded) await this.storage.put(HOLDS_KEY, this.holds);
  }

  /** Reads the holds stored before the Router was last evicted, and has `settle` store new ones. */
  load(): Promise<void> {
    this.loaded ??= this.storage.get<Map<string, RunningHold>>(HOLDS_KEY).then(
      (stored) => {
        for (const [id, hold] of stored ?? []) if (!this.holds.has(id)) this.holds.set(id, hold);
      },
      (error) => {
        this.loaded = undefined;
        throw error;
      },
    );
    return this.loaded;
  }
}
