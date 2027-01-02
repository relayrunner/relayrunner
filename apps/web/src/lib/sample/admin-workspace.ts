// Made-up data for the dev server without sign-in (VITE_AUTH_DISABLED).
import type {
  AdminWorkspaceDetail,
  JobsOverTime,
  WorkspaceRange,
  WorkspaceRateLimit,
} from "../admin-workspace.ts";

const HOUR = 3_600_000;

export function sampleAdminWorkspace(id: string): AdminWorkspaceDetail {
  const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString();
  return {
    id,
    name: "acme-robotics",
    logo: null,
    githubAccount: "acme-robotics",
    createdAt: "2026-11-21T14:02:00Z",
    members: [
      {
        userId: "u1",
        name: "Ada Lovelace",
        email: "ada@acme-robotics.dev",
        image: "https://avatars.githubusercontent.com/u/583231?v=4",
        role: "owner",
      },
      {
        userId: "u2",
        name: "Grace Hopper",
        email: "grace@acme-robotics.dev",
        image: null,
        role: "member",
      },
      {
        userId: "u3",
        name: "Linus Pauling",
        email: "linus@acme-robotics.dev",
        image: null,
        role: "member",
      },
    ],
    routers: [
      {
        name: "standard",
        isDefault: true,
        saved: true,
        repositories: [],
        steps: [
          { key: "machine" },
          { key: "github", limit: { percent: 80 } },
          { key: "blacksmith", spendLimit: { usd: 250 }, maxRunning: { vcpus: 32 } },
          { key: "depot", skipped: true },
          { key: "github" },
        ],
      },
      {
        name: "previews",
        isDefault: false,
        saved: true,
        repositories: ["acme-robotics/site", "acme-robotics/docs"],
        steps: [{ key: "machine", runners: "shared" }, { key: "github" }],
      },
      {
        name: "release",
        isDefault: false,
        saved: true,
        repositories: [],
        steps: [
          { key: "depot", spendLimit: { usd: 100 }, maxWait: { minutes: 5 } },
          { key: "github" },
        ],
      },
    ],
    machines: [
      {
        id: "m1",
        source: "connect",
        name: "ada-mbp",
        owner: "Ada Lovelace",
        os: "macos",
        arch: "arm64",
        cpus: 16,
        online: true,
        lastSeenAt: ago(0),
        paused: false,
        sharing: "anyone",
        jobs7d: 1_284,
      },
      {
        id: "m2",
        source: "connect",
        name: "build-box",
        owner: "Grace Hopper",
        os: "linux",
        arch: "x64",
        cpus: 32,
        online: true,
        lastSeenAt: ago(0),
        paused: false,
        sharing: "anyone",
        jobs7d: 3_902,
      },
      {
        id: "m3",
        source: "connect",
        name: "grace-studio",
        owner: "Grace Hopper",
        os: "macos",
        arch: "arm64",
        cpus: 12,
        online: false,
        lastSeenAt: ago(19),
        paused: true,
        sharing: "only_me",
        jobs7d: 41,
      },
    ],
  };
}

const RANGES: Record<WorkspaceRange, { count: number; bucketMs: number }> = {
  "24h": { count: 24, bucketMs: HOUR },
  "7d": { count: 7 * 8, bucketMs: 3 * HOUR },
  "30d": { count: 30, bucketMs: 24 * HOUR },
};

export function sampleWorkspaceJobs(range: WorkspaceRange = "7d"): JobsOverTime {
  const { count, bucketMs } = RANGES[range] ?? RANGES["7d"];
  const end = Math.floor(Date.now() / bucketMs) * bucketMs;
  const scale = bucketMs / HOUR;
  const buckets = Array.from({ length: count }, (_, i) => {
    const start = end - (count - 1 - i) * bucketMs;
    const hour = new Date(start).getUTCHours();
    const day = new Date(start).getUTCDay();
    const workday = day !== 0 && day !== 6;
    const curve = Math.max(0, Math.sin(((hour - 12) / 24) * Math.PI * 2) + 0.6);
    const base = (workday ? 60 : 14) * curve * scale + 4 * scale;
    const wobble = 0.75 + ((i * 7919) % 13) / 26;
    const routed = Math.round(base * wobble);
    // A burst of unroutable jobs, like a rate limit or offline machines.
    const burst = i > count * 0.62 && i < count * 0.7 ? 0.45 : 0.02;
    const notRouted = Math.round(routed * burst * (((i * 31) % 5) / 4 + 0.5));
    // Machines take most, GitHub the overflow, Blacksmith the Docker builds, Boat a trial.
    const blacksmith = Math.round(routed * (0.18 + ((i * 13) % 7) / 70));
    const github = Math.round(routed * (workday ? 0.14 : 0.3));
    const boat = i > count * 0.4 ? Math.round(routed * 0.08) : 0;
    const machine = Math.max(0, routed - blacksmith - github - boat);
    const providers = { machine, github, blacksmith, boat };
    return { start, routed, notRouted, providers };
  });
  const totals = new Map<string, number>();
  for (const b of buckets) {
    for (const [p, n] of Object.entries(b.providers)) totals.set(p, (totals.get(p) ?? 0) + n);
  }
  return {
    range,
    bucketMs,
    buckets,
    totals: {
      routed: buckets.reduce((s, b) => s + b.routed, 0),
      notRouted: buckets.reduce((s, b) => s + b.notRouted, 0),
    },
    providers: [...totals]
      .map(([provider, jobs]) => ({ provider, jobs }))
      .sort((a, b) => b.jobs - a.jobs),
  };
}

/** GitHub API use this hour, with `used` REST requests: near the limit unless asked for less. */
export function sampleWorkspaceRateLimit(used = 4_612): WorkspaceRateLimit {
  const reset = new Date(Date.now() + 23 * 60_000).toISOString();
  return {
    core: { limit: 5_000, used, remaining: 5_000 - used, reset },
    graphql: { limit: 5_000, used: 0, remaining: 5_000, reset },
    actionsRunnerRegistration: {
      limit: 10_000,
      used: 1_377,
      remaining: 8_623,
      reset,
    },
  };
}
