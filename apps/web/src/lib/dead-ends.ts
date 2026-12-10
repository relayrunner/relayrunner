import {
  isSandboxProvider,
  labelForShape,
  SHAPE_PLATFORM_NAMES,
  SKIPS_PUBLIC_REPOS,
  type HostedProviderId,
  type ShapePlatform,
} from "@relayrunner/providers";
import { sandboxCpus } from "@relayrunner/providers/sandbox";
import {
  noSizeText,
  RUNNER_LABELS,
  type RunnerKey,
  type RunnerStep,
} from "@relayrunner/runner-order";
import type { AutoJob } from "./auto-jobs.ts";

/**
 * The Router page's dead-end check: the recent jobs that no step of an order could ever take, so
 * they fail with "no eligible runner" however much room the runners have. Worked out in the browser
 * from what the page already loads (the order, and each job's row with what its relay asks for),
 * with no reads of its own. Caps don't count here: a capped step still takes jobs until its cap is
 * reached. Self-hosted never counts as a way out on its own, since a job only it can take fails
 * whenever no machine is online.
 */

/** How far back a job counts as one the repo still runs. */
export const DEAD_END_DAYS = 14;

/**
 * Why one of the providers a job's relay names can't take it in this order. `ordered`: the order
 * has a step for the provider (turned on or off).
 */
export type KeyBlock = { key: RunnerKey; ordered: boolean } & (
  | { kind: "missing" }
  | { kind: "off" }
  | { kind: "public" }
  | { kind: "no_size"; text: string }
);

export type DeadEnd = {
  job: AutoJob;
  /** The job's size in vCPUs, as the Router sizes it. */
  vcpus: number;
  /** Self-hosted can take it, so it runs while a machine is online and fails otherwise. */
  machineOnly: boolean;
  /** Why each other provider the relay names can't take it. */
  blocks: KeyBlock[];
  /** The one change to the order that would give it a way out, when there is one. */
  fix: { kind: "add" | "turn_on"; key: RunnerKey } | null;
};

export type DeadEndCheck = {
  /** Jobs with nowhere to run that nobody chose to leave. */
  open: DeadEnd[];
  /** Jobs with nowhere to run that someone chose "Leave it" for. */
  left: DeadEnd[];
  /** Jobs the check looked at: recent ones whose row says what their relay asks for. */
  checked: number;
};

function blockOf(
  key: RunnerKey,
  steps: RunnerStep[],
  job: AutoJob,
  vcpus: number,
  isPrivate: boolean,
): KeyBlock | null {
  const ofKey = steps.filter((step) => step.key === key);
  const ordered = ofKey.length > 0;
  // What the provider can't do comes first, so a fix only ever suggests one that could take the job.
  const platform = job.relay!.platform;
  if (isSandboxProvider(key)) {
    if (!isPrivate) return { key, ordered, kind: "public" };
    if (sandboxCpus(key, vcpus, platform) === null)
      return { key, ordered, kind: "no_size", text: sizeText(key, vcpus, platform) };
  } else {
    if (!isPrivate && SKIPS_PUBLIC_REPOS.includes(key as HostedProviderId))
      return { key, ordered, kind: "public" };
    if (
      job.relay!.sized.includes(key) &&
      labelForShape(key, platform, vcpus, { runId: 0, publicRepo: !isPrivate }) === null
    )
      return { key, ordered, kind: "no_size", text: sizeText(key, vcpus, platform) };
  }
  if (!ordered) return { key, ordered, kind: "missing" };
  if (ofKey.every((step) => step.skipped)) return { key, ordered, kind: "off" };
  return null;
}

// Whether a provider has runners of a platform at all. Same answer as sellsPlatform, without pulling
// it into the dashboard's shared first-load chunk.
const sells = (key: string, platform: ShapePlatform) =>
  labelForShape(key, platform, 0, { runId: 0 }) !== null;

// Like the Router's no_size reason: the size only when the provider has the platform at all.
function sizeText(key: RunnerKey, vcpus: number, platform: ShapePlatform) {
  if (platform === "linux") return noSizeText(key, vcpus);
  return noSizeText(key, sells(key, platform) ? vcpus : undefined, platform);
}

/**
 * The dead-end check of `steps` for `jobs`: each recent job whose relay is known, checked against
 * the order. `isPrivate` says whether a repo is private; one it can't tell counts as private.
 */
export function checkDeadEnds(
  steps: RunnerStep[],
  jobs: AutoJob[],
  {
    defaultSize,
    isPrivate = () => true,
    now = Date.now(),
  }: { defaultSize: number; isPrivate?: (repository: string) => boolean; now?: number },
): DeadEndCheck {
  const since = now - DEAD_END_DAYS * 86_400_000;
  const recent = jobs.filter((job) => job.relay && job.lastSeenAt >= since);
  const open: DeadEnd[] = [];
  const left: DeadEnd[] = [];
  const machineOn = steps.some((step) => step.key === "machine" && !step.skipped);
  for (const job of recent) {
    const relay = job.relay!;
    const vcpus = job.cpus ?? job.size ?? defaultSize;
    const priv = isPrivate(job.repository);
    const blocks: KeyBlock[] = [];
    let routable = false;
    for (const key of relay.keys) {
      if (key === "machine") continue;
      const block = blockOf(key, steps, job, vcpus, priv);
      if (!block) {
        routable = true;
        break;
      }
      blocks.push(block);
    }
    if (routable) continue;
    // Machines never run a public repo's jobs.
    const machineOnly = relay.keys.includes("machine") && machineOn && priv;
    const fixable = blocks.find((block) => block.kind === "missing" || block.kind === "off");
    const deadEnd: DeadEnd = {
      job,
      vcpus,
      machineOnly,
      blocks,
      fix: fixable
        ? { kind: fixable.kind === "missing" ? "add" : "turn_on", key: fixable.key }
        : null,
    };
    (job.deadEndLeft ? left : open).push(deadEnd);
  }
  return { open, left, checked: recent.length };
}

/**
 * One line on why a job has nowhere to run, for the check's list. Providers the relay could use
 * but the order leaves out are only named when the relay names them itself: a relay that leaves
 * its runner to the Router could go to any of them, and the fix button names the one to add.
 */
export function deadEndText(deadEnd: DeadEnd): string {
  const { job, machineOnly, blocks } = deadEnd;
  const relay = job.relay!;
  const named = relay.sized.length === 0;
  const others = relay.keys.filter((key) => key !== "machine");
  const head = machineOnly
    ? "Only Self-hosted can take it, so it fails whenever none of your machines is online."
    : "";
  if (others.length === 0)
    return machineOnly
      ? `Its relay only names Self-hosted. ${head.replace("Only Self-hosted can take it, so it", "It")}`
      : "Its relay only names Self-hosted, which can't take it in this order.";
  const inOrder = blocks.filter((block) => block.ordered);
  const reasons = (named ? blocks : inOrder).map((block) => {
    const name = RUNNER_LABELS[block.key];
    if (block.kind === "missing") return `${name} isn't in this order`;
    if (block.kind === "off") return `${name} is turned off`;
    if (block.kind === "public") return `${name} doesn't run public repos`;
    return block.text;
  });
  let why: string;
  if (named) {
    const list = others.map((key) => RUNNER_LABELS[key]).join(", ");
    why = `Its relay only names ${list}. ${sentence(reasons)}`;
  } else if (inOrder.length > 0 && inOrder.every((block) => block.kind === "no_size"))
    why = `No runner in this order has ${shapeAsk(deadEnd)}.`;
  else why = sentence(reasons) || (machineOnly ? "" : "No step in this order can take it.");
  return [head, why].filter(Boolean).join(" ");
}

// "an Intel macOS runner", or "a Linux x64 runner with 16 vCPU".
function shapeAsk({ job, vcpus }: DeadEnd) {
  const platform = SHAPE_PLATFORM_NAMES[job.relay!.platform];
  const article = /^[AEIOU]/i.test(platform) ? "an" : "a";
  const sized = job.relay!.sized.some((key) => sells(key, job.relay!.platform));
  return `${article} ${platform} runner${sized ? ` with ${vcpus} vCPU` : ""}`;
}

/** The platform and size a job asks for, like "Linux · 4 vCPU". */
export function deadEndShape({ job, vcpus }: DeadEnd) {
  const platform = SHAPE_PLATFORM_NAMES[job.relay!.platform];
  return job.relay!.sized.length > 0 ? `${platform} · ${vcpus} vCPU` : platform;
}

function sentence(parts: string[]) {
  if (parts.length === 0) return "";
  const text = parts.length <= 3 ? parts.join("; ") : `${parts.slice(0, 3).join("; ")}; and more`;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

/** Jobs stuck for the same reason, so the check shows one row and one fix for all of them. */
export type DeadEndGroup = {
  id: string;
  /** "3 jobs only run on your machines". */
  title: string;
  /** The reason, as a sentence after the title. */
  why: string;
  fix: DeadEnd["fix"];
  items: DeadEnd[];
};

/**
 * Groups dead ends by what would fix them: the same fix, a relay that only names machines, or a
 * platform and size no step has. Groups keep the order their first job came in.
 */
export function groupDeadEnds(items: DeadEnd[]): DeadEndGroup[] {
  const groups = new Map<string, DeadEndGroup>();
  for (const item of items) {
    const relay = item.job.relay!;
    let id: string;
    let text: (jobs: string, many: boolean) => { title: string; why: string };
    if (item.fix) {
      const { kind, key } = item.fix;
      const label = RUNNER_LABELS[key];
      id = `${kind}:${key}`;
      // A relay that names one runner needs that one; one the Router sizes could use several.
      const named = relay.keys.length === 1;
      text = (jobs, many) => ({
        title: named
          ? `${jobs} only ${many ? "use" : "uses"} ${label}`
          : `${jobs} ${many ? "fit" : "fits"} no step in this order`,
        why:
          kind === "add"
            ? `${named ? `${label} isn't in this order` : `Adding ${label} would take ${many ? "them" : "it"}`}.`
            : `${label} is turned off here.`,
      });
    } else if (relay.keys.every((key) => key === "machine")) {
      id = "machine";
      text = (jobs, many) => ({
        title: `${jobs} only ${many ? "run" : "runs"} on your machines`,
        why: `${many ? "They fail" : "It fails"} whenever none of your machines is online.`,
      });
    } else {
      const ask = shapeAsk(item);
      id = `shape:${ask}`;
      text = (jobs, many) => ({
        title: `${jobs} ${many ? "need" : "needs"} ${ask}`,
        why: item.machineOnly
          ? `No runner in this order has one, so only your machines can take ${many ? "them" : "it"}.`
          : "No runner in this order has one.",
      });
    }
    const group = groups.get(id) ?? { id, title: "", why: "", fix: item.fix, items: [] };
    group.items.push(item);
    const many = group.items.length > 1;
    Object.assign(group, text(`${group.items.length} ${many ? "jobs" : "job"}`, many));
    groups.set(id, group);
  }
  return [...groups.values()];
}
