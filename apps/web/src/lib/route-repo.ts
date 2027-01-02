// What the Router page's "Use this router" panel offers: the jobs in each repo that could use the
// router on show, and the prompt or workflow change that sends them to it.
import { hostedProviderOf, platformOf, runnerSize } from "@relayrunner/providers";
import { relayJobFor } from "@relayrunner/runner-order";
import type { AutoJob, RouterSetup, RouterUse } from "@relayrunner/api-types";

/** A job that could use the router, by the name GitHub shows. */
export type OpenJob = {
  name: string;
  /** The runs-on label it asks for, when it asks for one. Null too for a job with a relay. */
  label: string | null;
  /** Whether a relay already picks its runner, so it only has to name this router. */
  routed: boolean;
  /** Whether it ran as several legs, which can't share one relay. */
  matrix: boolean;
};

export type OpenWorkflow = { workflow: string; jobs: OpenJob[] };

/** A repo in the panel, with its jobs that don't use the router yet. */
export type OpenRepo = {
  id: number;
  name: string;
  /** Busiest first. Empty for a repo with no recent runs: `init` finds its jobs. */
  workflows: OpenWorkflow[];
};

/** A job picked in the panel, by the names GitHub shows. */
export type PickedJob = { workflow: string; job: string };

const ROUTE_SKILL_URL =
  "https://raw.githubusercontent.com/relayrunner/relayrunner/main/skills/relayrunner-route-jobs/SKILL.md";
/** Installs the agent skills (skills/ at the repo root) with the skills CLI. */
export const SKILLS_INSTALL = "npx skills add relayrunner/relayrunner";
// Ends both prompts: the skill for the details, and a nudge to install it so the next repo needs no prompt.
const DETAILS = `Details: ${ROUTE_SKILL_URL}\n\nIf the RelayRunner skills aren't installed, suggest \`${SKILLS_INSTALL}\` for next time.`;
const MATRIX_DOCS = "https://relayrunner.dev/docs/reference/relay-inputs#matrix-jobs";
const BRANCH = "relayrunner/route-jobs";
const PR_TITLE = "ci: route jobs through RelayRunner";
// Jobs that ship something start unchecked: `init` skips most of them, and they're the ones a
// person wants to look at before moving.
const SHIPS = /deploy|release|publish/i;

/**
 * The repos with jobs that could use the router, busiest first, then the ones with no recent runs.
 * Any job can move to a named router. The workspace's and a repo's own order take every job with a
 * relay already, so only jobs without one are left for those. One that's on a named router only
 * because its repo is linked to it can still name it.
 */
export function openRepos(
  setup: RouterSetup,
  autoJobs: AutoJob[],
  uses: RouterUse[],
  router: string | undefined,
): OpenRepo[] {
  const key = (...parts: (string | number | null)[]) => JSON.stringify(parts);
  const routed = new Set(autoJobs.map((job) => key(job.repositoryId, job.workflow, job.relayJob)));
  const using = new Set(
    uses.flatMap((use) =>
      use.jobs.flatMap((job) =>
        job.unnamed
          ? []
          : [job.name, job.shown].map((name) => key(use.repositoryId, use.workflow, name)),
      ),
    ),
  );
  const busy = new Map<number, { repo: OpenRepo; runs: number }>();
  for (const { repositoryId: id, repository, workflow, runs, jobs } of setup.workflows) {
    const open = jobs.flatMap((job): OpenJob[] => {
      const relay = relayJobFor(job.name);
      const isRouted = relay !== null && routed.has(key(id, workflow, relay));
      if (using.has(key(id, workflow, job.name)) || (isRouted && !router)) return [];
      return [
        {
          name: job.name,
          label: isRouted ? null : job.label,
          routed: isRouted,
          matrix: job.legs > 1,
        },
      ];
    });
    if (open.length === 0) continue;
    const seen = busy.get(id) ?? {
      repo: { id, name: repository, workflows: [] },
      runs: 0,
    };
    seen.repo.workflows.push({ workflow, jobs: open });
    seen.runs = Math.max(seen.runs, runs);
    busy.set(id, seen);
  }
  const ran = new Set(setup.workflows.map((w) => w.repositoryId));
  return [
    ...[...busy.values()]
      .sort((a, b) => b.runs - a.runs || a.repo.name.localeCompare(b.repo.name))
      .map(({ repo }) => repo),
    ...setup.repos
      .filter((repo) => !ran.has(repo.id))
      .map((repo) => ({
        id: repo.id,
        name: repo.fullName,
        workflows: [],
      })),
  ];
}

export const jobKey = (workflow: string, job: string) => JSON.stringify([workflow, job]);

/**
 * The jobs the panel starts with checked, by jobKey: for a named router the busiest workflow's,
 * since it's for some jobs and not all of them.
 */
export function defaultPicks(repo: OpenRepo, router?: string): Set<string> {
  const safe = repo.workflows.flatMap((w) => {
    const jobs = w.jobs.filter((job) => !SHIPS.test(job.name) && !SHIPS.test(w.workflow));
    return jobs.length > 0 ? [jobs.map((job) => jobKey(w.workflow, job.name))] : [];
  });
  return new Set((router ? safe.slice(0, 1) : safe).flat());
}

/** The repo with only its picked jobs, in the order the panel lists them. */
export const pickedFrom = (repo: OpenRepo, picks: Set<string>): OpenWorkflow[] =>
  repo.workflows.flatMap((w) => {
    const jobs = w.jobs.filter((job) => picks.has(jobKey(w.workflow, job.name)));
    return jobs.length > 0 ? [{ ...w, jobs }] : [];
  });

/** A line of a workflow change: kept, added or removed. */
export type ChangeLine = { kind: " " | "+" | "-"; text: string };

// The relay's shape for a job's old label, as `init` writes it: its OS, and the arch and size when
// they aren't the standard ones.
function shapeOf(label: string | null): string[] {
  const name = label?.toLowerCase() ?? "";
  const platform = platformOf(name) ?? "linux";
  const os = platform === "arm" ? "linux" : platform;
  const arm = platform === "arm" || /(^|[-_.])arm(64)?($|[-_.])/.test(name);
  const arch = os === "macos" ? name.includes("intel") && "x64" : arm && "arm64";
  const size = name && os !== "macos" ? runnerSize(hostedProviderOf(name) ?? "github", name) : null;
  return [
    `os: ${os}`,
    ...(arch ? [`arch: ${arch}`] : []),
    ...(size && size.vcpus > 2 ? [`cpus: ${size.vcpus}`] : []),
  ];
}

/** What to change in each workflow file so its picked jobs use the router. */
export function workflowChange(workflows: OpenWorkflow[], router?: string): ChangeLine[] {
  const keep = (text: string): ChangeLine => ({ kind: " ", text });
  const add = (text: string): ChangeLine => ({ kind: "+", text });
  return workflows.flatMap(({ workflow, jobs }, i) => [
    ...(i > 0 ? [keep("")] : []),
    keep(`# ${workflow}`),
    keep("jobs:"),
    ...jobs.flatMap((job, j): ChangeLine[] => {
      // GitHub shows a job's `name:`, which can't always be its id in the file.
      const id = relayJobFor(job.name)
        ? job.name
        : job.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "job";
      const gap = j > 0 ? [keep("")] : [];
      if (job.routed)
        return [
          ...gap,
          keep(`  relay-${id}:`),
          keep("    uses: relayrunner/actions/.github/workflows/relay.yml@v1"),
          keep("    with:"),
          ...(router ? [add(`      router: ${router}`)] : []),
        ];
      if (job.matrix) return [...gap, keep(`  # ${job.name} is a matrix: ${MATRIX_DOCS}`)];
      return [
        ...gap,
        add(`  relay-${id}:`),
        add("    uses: relayrunner/actions/.github/workflows/relay.yml@v1"),
        add("    with:"),
        ...shapeOf(job.label).map((line) => add(`      ${line}`)),
        ...(router ? [add(`      router: ${router}`)] : []),
        add(""),
        keep(`  ${id}:`),
        ...(job.label ? [{ kind: "-" as const, text: `    runs-on: ${job.label}` }] : []),
        add(`    needs: relay-${id}`),
        add(`    runs-on: \${{ needs.relay-${id}.outputs.runner }}`),
      ];
    }),
  ]);
}

/** The change as it reads once made, to paste. */
export const changeText = (lines: ChangeLine[]) =>
  lines.flatMap(({ kind, text }) => (kind === "-" ? [] : [text])).join("\n");

// The steps after the agent has a checkout. Not `named`: every job init
// finds, for a repo with no recent runs to name jobs from. `auto`: init writes each job's shape
// (`os`, plus `arch` and `cpus` when its label asks), so every provider can take it and its size
// is set on the Router page. Otherwise `--exact` keeps each job's label.
function routeSteps(named: boolean, auto: boolean): string[] {
  const flags = auto ? " --json" : " --exact --json";
  return [
    named
      ? "Run `npx relayrunner@latest init --plan --json`. Match the jobs listed by workflow and job name, and leave every other job alone. If init refuses the repo, say why and skip it."
      : "Run `npx relayrunner@latest init --plan --json`. If init refuses the repo, say why and skip it.",
    named
      ? `Run \`npx relayrunner@latest init --apply <those job ids>${flags}\`. If init skips one, don't hand-edit it; say why.`
      : `Run \`npx relayrunner@latest init --apply all${flags}\`. Don't hand-edit skipped jobs; say why each was skipped.`,
  ];
}

// Offers the pull request checks in the same PR, where the repo has no relayrunner.yml yet.
const CHECKS_STEP = `If the repo has no relayrunner.yml in .github/ or the root, offer to add .github/relayrunner.yml with \`checks: { pr-title: true, pr-description: true }\` in the same PR. Suggest pr-title only if recent commits already follow Conventional Commits. Add it only if I say yes.`;

const numbered = (steps: string[]) => steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
const jobLine = (job: PickedJob) => `${job.workflow} / ${job.job}`;

/** What to paste into a coding agent to route one repo's picked jobs and open a PR. */
export function routePrompt(repo: string, jobs: PickedJob[] | null, auto: boolean): string {
  const named = jobs !== null;
  const intro = named
    ? `Route these GitHub Actions jobs in ${repo} through RelayRunner:\n${jobs.map((job) => `- ${jobLine(job)}`).join("\n")}`
    : `Route ${repo}'s GitHub Actions jobs through RelayRunner.`;
  return [
    intro,
    numbered([
      `Work in a checkout of ${repo} (clone it with gh if needed), on a new branch named ${BRANCH}.`,
      ...routeSteps(named, auto),
      CHECKS_STEP,
      `Show me \`git diff\`. When I approve, commit, push, and open a PR titled "${PR_TITLE}".`,
    ]),
    DETAILS,
  ].join("\n\n");
}

/** Asks a coding agent to change a renamed router's name in the workflows that use it. */
export function renamePrompt(
  uses: { repository: string; workflow: string; file: string | null }[],
  from: string,
  to: string,
): string {
  return [
    `I'm renaming the RelayRunner router "${from}" to "${to}". Change it in these GitHub Actions workflows:\n${uses.map(({ repository, workflow, file }) => `- ${repository}: ${file ?? workflow}`).join("\n")}`,
    numbered([
      "Work in a checkout of each repo (clone it with gh if needed), on a new branch.",
      `Change every \`router: ${from}\` to \`router: ${to}\`, in the relay jobs' \`with:\` and in the entries of their \`jobs\` inputs. Look in the repo's other workflows too, and change nothing else.`,
      `Show me \`git diff\`. When I approve, commit, push, and open a PR in each repo titled "ci: use the ${to} router".`,
    ]),
  ].join("\n\n");
}

/** What to paste into a coding agent to send one repo's picked jobs to a named router. */
export function routerPrompt(repo: string, jobs: PickedJob[] | null, router: string): string {
  return [
    jobs
      ? `Send these GitHub Actions jobs in ${repo} to the RelayRunner router "${router}":\n${jobs.map((job) => `- ${jobLine(job)}`).join("\n")}`
      : `Send ${repo}'s GitHub Actions jobs to the RelayRunner router "${router}".`,
    numbered([
      `Work in a checkout of ${repo} (clone it with gh if needed), on a new branch named relayrunner/${router}-router.`,
      jobs
        ? "Run `npx relayrunner@latest init --plan --json`, and match the jobs listed by workflow and job name. Leave every other job alone."
        : "Run `npx relayrunner@latest init --plan --json`, and ask me which jobs to send.",
      "If any of them has no relay yet, run `npx relayrunner@latest init --apply <those job ids> --json`. If init skips one, don't hand-edit it; say why.",
      `Add \`router: ${router}\` under \`with:\` in each one's relay job. If a relay lists several jobs in its \`jobs\` input, add it to the job's own entry there.`,
      `Show me \`git diff\`. When I approve, commit, push, and open a PR titled "ci: use the ${router} router".`,
    ]),
    DETAILS,
  ].join("\n\n");
}
