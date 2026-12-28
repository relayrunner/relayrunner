// Connected machines for the dev preview (lib/sample/answers.ts), like GET /api/machines.
import type {
  GitHubRunner,
  GitHubRunners,
  Machine,
  MachineSharing,
  OtherMachine,
} from "../machines.ts";
import { RUNNERS } from "./ledger.ts";
import { sampleMachineJobs } from "./live-jobs.ts";
import { ADA } from "./people.ts";

// The dev preview's machines, matching the sample reports' `machine:` keys.
const SAMPLE_MACHINE: Machine = {
  id: "sample",
  name: "ada-mbp",
  os: "linux",
  arch: "arm64",
  labels: ["self-hosted", "Linux", "ARM64"],
  lastSeenAt: null,
  revokedAt: null,
  createdAt: "2026-11-01T00:00:00Z",
  source: "connect",
  device: {
    kind: "laptop",
    model: "MacBook Pro",
    modelId: "Mac15,9",
    chip: "Apple M3 Max",
    cpuCores: 16,
    memoryMb: 49_152,
    osVersion: "macOS 26.1",
    reportedAt: null,
  },
  vm: { cpus: 4, memoryGb: 8, cacheGb: 10, dockerCacheGb: 10 },
  cli: { version: "0.9.0", update: null },
  macApp: { version: "0.2.0" },
  // A newer runner came out last week.
  runner: {
    version: "2.330.0",
    update: "2.331.0",
    updateBy: new Date(Date.now() + 23 * 86_400_000).toISOString(),
  },
  owner: "Ada",
  mine: true,
  sharing: "only_me",
  status: {
    online: true,
    state: "idle",
    connectedAt: Date.now() - 2 * 3_600_000,
    slots: 2,
    running: 0,
  },
};

// A machine running the sample's live jobs on it (live-jobs.ts).
const busy = (key: string, slots: number): Pick<Machine, "status" | "job" | "jobs"> => {
  const jobs = sampleMachineJobs(key);
  return {
    status: { ...SAMPLE_MACHINE.status!, state: "busy", slots, running: jobs.length },
    job: jobs[0],
    jobs,
  };
};

/** The machine as it looks when its disk keeps filling up: skipped now, or working again. */
export const failingMachine = (machine: Machine, skipped: boolean): Machine => ({
  ...machine,
  canRevoke: true,
  unhealthy: skipped ? { cause: "disk_full", failures: 1, retryAt: Date.now() + 600_000 } : null,
  recentFailures: {
    cause: "disk_full",
    times: 4,
    since: Date.now() - 50 * 3_600_000,
    recoveredAt: skipped ? null : Date.now() - 20 * 60_000,
  },
});

export const SAMPLE_MACHINES: Machine[] = [
  { ...SAMPLE_MACHINE, ...busy(RUNNERS.adaMbp.key, 4) },
  {
    ...SAMPLE_MACHINE,
    id: "sample-mini",
    name: "studio-mini",
    device: {
      ...SAMPLE_MACHINE.device!,
      kind: "desktop",
      model: "Mac mini",
      modelId: "Mac16,10",
      chip: "Apple M4 Pro",
      cpuCores: 14,
      memoryMb: 24_576,
    },
    // Left connected past GitHub's cutoff.
    runner: {
      version: "2.328.0",
      update: "2.331.0",
      updateBy: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    },
    status: { online: false, state: null, connectedAt: null },
  },
  // A big Linux box that can run 16 jobs at once.
  {
    ...SAMPLE_MACHINE,
    id: "sample-linux",
    name: "ci-box",
    sharing: "anyone",
    os: "linux",
    arch: "x64",
    labels: ["self-hosted", "Linux", "X64"],
    device: {
      ...SAMPLE_MACHINE.device!,
      kind: "desktop",
      model: null,
      modelId: null,
      chip: "AMD Ryzen 9 7950X",
      cpuCores: 32,
      memoryMb: 131_072,
      osVersion: "Ubuntu 24.04",
    },
    macApp: null,
    runner: { version: "2.331.0", update: null, updateBy: null },
    ...busy(RUNNERS.ciBox.key, 16),
  },
  {
    ...SAMPLE_MACHINE,
    id: "sample-grace",
    name: "grace-mbp",
    owner: "Grace",
    mine: false,
    canRevoke: false,
    macApp: { version: "0.7.0" },
    runner: { version: "2.331.0", update: null, updateBy: null },
    device: {
      ...SAMPLE_MACHINE.device!,
      model: "MacBook Air",
      chip: "Apple M4",
      cpuCores: 10,
      memoryMb: 24_576,
    },
    status: { ...SAMPLE_MACHINE.status!, state: "idle" },
    job: null,
    jobs: [],
  },
  {
    id: "sample-github",
    name: "build-01",
    os: "linux",
    arch: "x64",
    labels: ["self-hosted", "Linux", "X64", "gpu"],
    routingLabel: "rr-runner-3f9a2c1e",
    lastSeenAt: null,
    revokedAt: null,
    createdAt: "2026-11-01T00:00:00Z",
    source: "github",
    github: {
      org: "acme",
      repo: "acme/app",
      runnerId: 7,
      missing: false,
      unreachable: false,
      checkedAt: Date.now() - 12_000,
    },
    device: null,
    owner: "acme",
    mine: false,
    sharing: "anyone",
    status: { online: true, state: "idle", connectedAt: null },
  },
];

// The machines as this page load has left them: a change to them lasts until a reload.
let machines = SAMPLE_MACHINES;
export const sampleMachines = () => machines;

/** The user's Mac that runs jobs in another of their workspaces. */
export const sampleOtherMachines = (): OtherMachine[] => {
  const { id, name, os, arch, device } = SAMPLE_MACHINE;
  return [
    { id, name, os, arch, device, online: true, sharing: "only_me", workspaces: ["ada-labs"] },
  ];
};

/** What was done to the machines since the page loaded, for the Activity log. */
export const machineChanges: {
  at: string;
  machine: Pick<Machine, "id" | "name">;
  change: { paused: boolean } | { sharing: MachineSharing };
}[] = [];

function changeMachine(
  id: string,
  change: (typeof machineChanges)[number]["change"],
  fields: Partial<Machine>,
) {
  machines = machines.map((each) => (each.id === id ? { ...each, ...fields } : each));
  const machine = machines.find((each) => each.id === id)!;
  machineChanges.push({ at: new Date().toISOString(), machine, change });
  return { machine };
}

/** Pauses a machine, so new jobs skip it, or resumes it. */
export const pauseSampleMachine = (id: string, paused: boolean) =>
  changeMachine(
    id,
    { paused },
    { paused: paused ? { at: new Date().toISOString(), by: ADA.name } : null },
  );

/** Sets whose jobs a machine takes. */
export const shareSampleMachine = (id: string, sharing: MachineSharing) =>
  changeMachine(id, { sharing }, { sharing });

/** Revoking a machine, or taking it out of the workspace. */
export function removeSampleMachine(id: string) {
  machines = machines.filter((machine) => machine.id !== id);
  return { removed: id };
}

/** Adds runners from sampleGithubRunners, each like build-01. */
export function addSampleRunners(ids: number[]) {
  const like = SAMPLE_MACHINES.find((machine) => machine.id === "sample-github")!;
  const added = sampleGithubRunners()
    .runners.filter((runner) => ids.includes(runner.id) && !runner.machineId)
    .map((runner): Machine => ({
      ...like,
      id: `sample-github-${runner.id}`,
      name: runner.name,
      labels: runner.labels,
      github: { ...like.github!, repo: null, runnerId: runner.id },
      status: { online: runner.status === "online", state: "idle", connectedAt: null },
    }));
  machines = [...machines, ...added];
  return { added, skipped: [] };
}

/** The org's self-hosted runners on GitHub: build-01, added already, and two that could be. */
export function sampleGithubRunners() {
  const runner = (id: number, name: string, rest: Partial<GitHubRunner> = {}): GitHubRunner => ({
    id,
    name,
    os: "linux",
    arch: "x64",
    status: "online",
    busy: false,
    labels: ["self-hosted", "Linux", "X64"],
    access: "Default group · all private repos",
    repo: null,
    blocked: null,
    machineId: machines.find((machine) => machine.github?.runnerId === id)?.id ?? null,
    lastJobAt: new Date(Date.now() - id * 3_600_000).toISOString(),
    ...rest,
  });
  return {
    installationId: 1,
    org: "acme",
    personal: false,
    runners: [
      runner(7, "build-01"),
      runner(8, "build-02", { busy: true }),
      runner(9, "build-03", { status: "offline" }),
    ],
    moreRepos: false,
    repoNotFound: false,
  } satisfies GitHubRunners;
}
