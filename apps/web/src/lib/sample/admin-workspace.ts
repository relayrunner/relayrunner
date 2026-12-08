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
    name: "hobo-labs",
    logo: "https://avatars.githubusercontent.com/u/9919?v=4",
    githubAccount: "hobo-labs",
    createdAt: "2026-11-21T14:02:00Z",
    members: [
      {
        userId: "u1",
        name: "Ada Lovelace",
        email: "ada@hobo-labs.dev",
        image: "https://avatars.githubusercontent.com/u/583231?v=4",
        role: "owner",
      },
      {
        userId: "u2",
        name: "Grace Hopper",
        email: "grace@hobo-labs.dev",
        image: "https://avatars.githubusercontent.com/u/1?v=4",
        role: "member",
      },
      {
        userId: "u3",
        name: "Linus Pauling",
        email: "linus@hobo-labs.dev",
        image: null,
        role: "member",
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
    return { start, routed, notRouted };
  });
  return {
    range,
    bucketMs,
    buckets,
    totals: {
      routed: buckets.reduce((s, b) => s + b.routed, 0),
      notRouted: buckets.reduce((s, b) => s + b.notRouted, 0),
    },
  };
}

export function sampleWorkspaceRateLimit(): WorkspaceRateLimit {
  const reset = new Date(Date.now() + 23 * 60_000).toISOString();
  return {
    core: { limit: 5_000, used: 4_612, remaining: 388, reset },
    graphql: { limit: 5_000, used: 0, remaining: 5_000, reset },
    actionsRunnerRegistration: { limit: 10_000, used: 1_377, remaining: 8_623, reset },
  };
}
