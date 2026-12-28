// One relay for several jobs: the relay's `jobs` input names each job it routes, with the inputs a
// relay of its own would take, and the relay answers with a `runners` output, a JSON object of
// each job's runner (a list of them for an entry with `count`, one per matrix leg):
//
//   with:
//     jobs: |
//       test: auto
//       e2e: { os: linux, cpus: 8 }
//       shards: { github: ubuntu-latest, count: 4 }
//
//   runs-on: ${{ fromJSON(needs.relay.outputs.runners).e2e }}
//   runs-on: ${{ fromJSON(needs.relay.outputs.runners).shards[strategy.job-index] }}
//
// Every entry walks the runner order on its own when the relay runs. Machines are left out: a
// machine is held for its job from the walk until the job queues, so a relay that routes a whole
// run up front would hold machines for jobs that start much later.
import { AUTO, ROUTER_INPUT, RUNNER_KEYS } from "@relayrunner/runner-order";
import { parse } from "yaml";
import { errorMessage } from "../errors.ts";
import { context, isRecord, scalar } from "./pipeline-context.ts";

export const BATCH_INPUT = "jobs";

// The most runners one relay hands out: a matrix's cap.
export const MAX_BATCH_RUNNERS = 256;

const SHAPE_INPUTS = ["os", "arch", "cpus"];
const ENTRY_INPUTS = new Set<string>([...RUNNER_KEYS, ...SHAPE_INPUTS, ROUTER_INPUT, "count"]);
// GitHub's rule for job ids, which entries usually match.
const ENTRY_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export interface BatchEntry {
  // The entry's name in `jobs`, and the key of its runner in `runners`.
  name: string;
  // The relay inputs this entry routes with, read like a relay's own `inputs` context.
  inputs: Map<string, unknown>;
  // Matrix legs: the entry's runner in `runners` is a list this long. Left out for one runner.
  count?: number;
}

export type RelayBatch = { entries: BatchEntry[] } | { error: string };

/** The relay's `jobs` entries, why they can't be read, or null for a relay without `jobs`. */
export function relayBatch(contextData: unknown): RelayBatch | null {
  const raw = scalar(context(contextData, "inputs")?.get(BATCH_INPUT));
  if (typeof raw !== "string" || !raw.trim()) return null;
  let doc: unknown;
  try {
    doc = parse(raw);
  } catch (error) {
    return { error: `\`jobs\` isn't valid YAML (${errorMessage(error).split("\n")[0]})` };
  }
  if (!isMapping(doc) || Object.keys(doc).length === 0)
    return { error: "`jobs` should map each job's name to its inputs, such as `test: auto`" };
  const entries: BatchEntry[] = [];
  for (const [name, value] of Object.entries(doc)) {
    if (!ENTRY_NAME.test(name))
      return { error: `\`${name}\` in \`jobs\` should be a job id (letters, digits, - and _)` };
    const entry = readEntry(name, value);
    if ("error" in entry) return entry;
    entries.push(entry);
  }
  const runners = batchSize(entries);
  if (runners > MAX_BATCH_RUNNERS)
    return {
      error: `\`jobs\` asks for ${runners} runners; one relay hands out at most ${MAX_BATCH_RUNNERS}`,
    };
  return { entries };
}

function readEntry(name: string, value: unknown): BatchEntry | { error: string } {
  // `test: auto`, or `test:` with nothing: the job's size comes from the Router page.
  if (value === null || (typeof value === "string" && value.trim().toLowerCase() === AUTO))
    return { name, inputs: new Map() };
  if (!isMapping(value))
    return { error: `\`${name}\` in \`jobs\` should be \`auto\` or a map of relay inputs` };
  const inputs = new Map<string, unknown>();
  let count: number | undefined;
  for (const [key, input] of Object.entries(value)) {
    if (!ENTRY_INPUTS.has(key))
      return { error: `\`${name}\` in \`jobs\` sets \`${key}\`, which isn't a relay input` };
    if (key === "count") {
      if (!Number.isSafeInteger(input) || (input as number) < 1)
        return { error: `\`count\` for \`${name}\` should be a whole number of runners` };
      count = input as number;
    } else if (typeof input === "string" || typeof input === "number") inputs.set(key, input);
    else if (Array.isArray(input) && input.every((label) => typeof label === "string"))
      inputs.set(key, input.join(","));
    else if (input !== null)
      return { error: `\`${key}\` for \`${name}\` in \`jobs\` should be text or a number` };
  }
  return { name, inputs, ...(count !== undefined && { count }) };
}

/** The `runners` output: each entry's runner, or its list of runners. */
export function batchRunners(entries: BatchEntry[], runners: string[]): string {
  let at = 0;
  const out: Record<string, string | string[]> = {};
  for (const entry of entries) {
    if (entry.count === undefined) out[entry.name] = runners[at++]!;
    else {
      out[entry.name] = runners.slice(at, at + entry.count);
      at += entry.count;
    }
  }
  return JSON.stringify(out);
}

/** How many runners the batch hands out. */
export const batchSize = (entries: BatchEntry[]) =>
  entries.reduce((total, entry) => total + (entry.count ?? 1), 0);

/** How Activity and the Router page name a leg: `test`, or `shards (2)` for a matrix leg. */
export const legName = (name: string, leg: number | undefined) =>
  leg === undefined ? name : `${name} (${leg + 1})`;

/** The entry a leg's name (legName) belongs to: `shards` for `shards (2)`, null without a leg. */
export const entryOfLeg = (name: string) => / \(\d+\)$/.exec(name) && name.replace(/ \(\d+\)$/, "");

const isMapping = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value);
