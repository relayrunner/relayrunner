import type { RunnerStep } from "@relayrunner/runner-order";
import { api } from "@/lib/api";

// One workspace for operators (GET /api/admin/workspaces/:id), behind Cloudflare Access.
export type WorkspaceRange = "24h" | "7d" | "30d";

export type AdminRouter = {
  name: string;
  /** Jobs that name no router use this one. */
  isDefault: boolean;
  /** False for the first router while nobody has changed it. */
  saved: boolean;
  /** The repos whose jobs use it without naming it. */
  repositories: string[];
  steps: RunnerStep[];
};

export type AdminWorkspaceDetail = {
  id: string;
  name: string;
  logo: string | null;
  githubAccount: string | null;
  createdAt: string;
  members: {
    userId: string;
    name: string;
    email: string;
    image: string | null;
    role: string;
  }[];
  /** The first router first. Missing from an API older than the field. */
  routers?: AdminRouter[];
  machines: {
    id: string;
    name: string;
    source: string;
    owner: string | null;
    os: string | null;
    arch: string | null;
    cpus: number | null;
    /** Null for a runner added from GitHub, whose status isn't read here. */
    online: boolean | null;
    lastSeenAt: string | null;
    paused: boolean;
    sharing: "only_me" | "anyone";
    jobs7d: number;
  }[];
};

export type JobsOverTime = {
  range: WorkspaceRange;
  bucketMs: number;
  buckets: {
    start: number;
    routed: number;
    notRouted: number;
    /** Routed jobs by the provider that took them ('machine', 'github', 'blacksmith' and so on). */
    providers: Record<string, number>;
  }[];
  totals: { routed: number; notRouted: number };
  /** The providers that took jobs in the range, most jobs first. */
  providers: { provider: string; jobs: number }[];
};

export type RateBucket = {
  limit: number;
  used: number;
  remaining: number;
  reset: string;
};
export type WorkspaceRateLimit = {
  core: RateBucket | null;
  graphql: RateBucket | null;
  actionsRunnerRegistration: RateBucket | null;
};

export const getAdminWorkspace = (id: string) =>
  api<AdminWorkspaceDetail>(`/admin/workspaces/${encodeURIComponent(id)}`);
const BUCKET_MS: Record<WorkspaceRange, number> = {
  "24h": 3_600_000,
  "7d": 3 * 3_600_000,
  "30d": 86_400_000,
};

/** Routed and unrouted jobs, in bars that start on the reader's hour (or midnight for days). */
export function getWorkspaceJobs(id: string, range: WorkspaceRange, now = Date.now()) {
  const from = new Date(now - { "24h": 1, "7d": 7, "30d": 30 }[range] * 86_400_000);
  if (BUCKET_MS[range] >= 86_400_000) from.setHours(0, 0, 0, 0);
  else from.setMinutes(0, 0, 0);
  if (range === "7d") from.setHours(Math.floor(from.getHours() / 3) * 3);
  return api<JobsOverTime>(
    `/admin/workspaces/${encodeURIComponent(id)}/jobs?range=${range}&origin=${from.getTime()}`,
  );
}
export const getWorkspaceRateLimit = (id: string) =>
  api<WorkspaceRateLimit>(`/admin/workspaces/${encodeURIComponent(id)}/rate-limit`);

/** One credit on the workspace's balance, as Admin sees it (apps/api/src/operator/grant-credit.ts). */
export type AdminCredit = {
  id: string;
  amountMicros: number;
  /** stripe, auto_top_up, grant or staging. */
  source: string;
  createdAt: string;
  /** Who paid or granted it, when their account is still there. */
  by: string | null;
};
export type AdminBalance = {
  balanceMicros: number;
  heldMicros: number;
  spendableMicros: number;
  credits: AdminCredit[];
};
export const getWorkspaceBalance = (id: string) =>
  api<AdminBalance>(`/admin/workspaces/${encodeURIComponent(id)}/balance`);

/** Previews a grant without `confirm`, and applies it with the preview's token. */
export const grantCredit = (
  id: string,
  grant: { amountUsd: number; reason: string; confirm?: string },
) =>
  api<{ preview: string; confirm: string } | { applied: string }>(
    `/admin/workspaces/${encodeURIComponent(id)}/credits`,
    { method: "POST", body: JSON.stringify(grant) },
  );
