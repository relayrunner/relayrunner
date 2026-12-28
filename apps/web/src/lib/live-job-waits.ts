// What the Runners page says of its live jobs (live-jobs.ts): runners busy and idle, and why a queued
// job waits. Apart from the read, since every page's first load carries what a route file imports.
import type { LiveJob } from "@relayrunner/api-types";
import { capacity } from "./capacity.ts";
import type { Environment } from "./job-times.ts";
import type { Machine } from "./machines.ts";
import { runnerUpdate } from "./runner-update.ts";

/** The workspace's self-hosted runners right now, counting each machine's slots as runners. */
export function runnerCounts(machines: Machine[]) {
  let total = 0;
  let running = 0;
  let idle = 0;
  let offline = 0;
  let paused = 0;
  for (const machine of machines) {
    if (machine.revokedAt) continue;
    const slots = capacity(machine.status);
    total += slots.slots;
    running += slots.running;
    // Like its card: a paused machine reads as paused even while it's offline.
    if (machine.paused) paused += slots.slots - slots.running;
    else if (!machine.status?.online) offline += slots.slots;
    else idle += slots.slots - slots.running;
  }
  return { total, running, idle, offline, paused };
}

/**
 * Why a queued job is still waiting. `problem` marks a wait that won't end on its own. `holding` is
 * the jobs that take the slots it waits for, when all of them are known: busyText (running-now.ts)
 * says when one frees.
 */
export type WaitReason = { text: string; problem: boolean; holding?: LiveJob[] };

// The label of a job in line for any of several machines, none of them chosen yet: its route's, or
// the one the runners added from GitHub share (apps/api/src/routing/labels.ts, github-runners.ts).
// Only connected machines take the first, and only runners added from GitHub the second.
const ROUTE_LABEL = /^rr-[0-9a-f]{12}$/i;
const POOL_LABEL = /^rr-pool-[0-9a-f]{8}$/i;

/** Which kind of machine a job in line waits for, or null when it isn't in line. */
function inLineFor(job: LiveJob) {
  if (job.labels.some((label) => ROUTE_LABEL.test(label))) return "connect";
  if (job.labels.some((label) => POOL_LABEL.test(label))) return "github";
  return null;
}

/** Every one of the job's labels is one of the runner's, as GitHub matches them: ignoring case. */
function hasLabels(job: string[], runner: string[] | undefined) {
  if (!runner?.length) return false;
  const have = new Set(runner.map((label) => label.toLowerCase()));
  return job.every((label) => have.has(label.toLowerCase()));
}

/**
 * The Router's fits (apps/api/src/routing/routing.ts): the machine's own labels, or its VM's. A job
 * in line no longer has the labels it asked for, so any machine of the right kind may be its.
 */
export function matches(job: LiveJob, machine: Machine) {
  const kind = inLineFor(job);
  if (kind) return kind === (machine.source ?? "connect");
  return hasLabels(job.labels, machine.labels) || hasLabels(job.labels, machine.isolatedLabels);
}

/**
 * Why a queued job hasn't started, from the runner it's waiting for: its machine's state, the
 * workspace's runners with its labels, or the cloud service that runs it.
 */
export function waitReason(
  job: LiveJob,
  env: Environment | undefined,
  machines: Machine[],
  running: LiveJob[] = [],
): WaitReason {
  const provider = job.environment.split(":")[0];
  // A shared machine may be running another workspace's job, which isn't in `running`. Any of the
  // slots could free first, so with one unknown there's nothing to say.
  const holding = (on: Machine[]) => {
    const known = running.filter((each) =>
      on.some((machine) => `machine:${machine.id}` === each.environment),
    );
    const taken = on.reduce((sum, machine) => sum + capacity(machine.status).running, 0);
    return known.length === taken ? known : undefined;
  };
  if (provider === "machine") {
    const machine = machines.find((each) => `machine:${each.id}` === job.environment);
    if (!machine) return { text: "Waiting for its machine", problem: false };
    if (!machine.status?.online) return { text: `${machine.name} is offline`, problem: true };
    if (machine.paused) return { text: `${machine.name} is paused`, problem: true };
    // Past GitHub's cutoff, GitHub may stop sending it jobs at all.
    if (runnerUpdate(machine)?.overdue)
      return { text: `${machine.name} needs a runner update`, problem: true };
    if (!capacity(machine.status).free)
      return { text: `${machine.name} is busy`, problem: false, holding: holding([machine]) };
    return { text: `Starting on ${machine.name}`, problem: false };
  }
  const inLine = inLineFor(job) !== null;
  if (inLine || provider === "self-hosted" || provider === "other") {
    const fits = machines.filter((machine) => !machine.revokedAt && matches(job, machine));
    if (!fits.length && inLine) return { text: "In line for a free machine", problem: false };
    if (!fits.length) return { text: `No runner with ${job.labels.join(", ")}`, problem: true };
    const online = fits.filter((machine) => machine.status?.online);
    if (!online.length) return { text: "Matching runners are offline", problem: true };
    const open = online.filter((machine) => !machine.paused);
    if (!open.length) return { text: "Matching runners are paused", problem: true };
    if (open.every((machine) => runnerUpdate(machine)?.overdue))
      return { text: "Matching runners need a runner update", problem: true };
    if (inLine) return { text: "In line for a free machine", problem: false };
    const idle = open.filter((machine) => capacity(machine.status).free).length;
    if (idle)
      return { text: `${idle} idle ${idle === 1 ? "runner" : "runners"} match`, problem: false };
    const text =
      open.length === 1 ? `${open[0]!.name} is busy` : `${open.length} matching, all busy`;
    return { text, problem: false, holding: holding(open) };
  }
  if (provider === "github") return { text: "Waiting for GitHub", problem: false };
  if (provider === "container") return { text: "Waiting for a container", problem: false };
  return { text: `Waiting for ${env?.detail || env?.label || "its runner"}`, problem: false };
}
