// What a sandbox provider (packages/providers/src/sandbox.ts) has to do for RelayRunner. The API
// owns everything GitHub-side and the job's lifecycle (src/durable-objects/sandbox-runner.ts): it
// mints the one-job runner, decides the sandbox's size and whether the job may save the cache,
// watches the job and deletes the runner. An adapter only connects to the workspace's own account
// and starts, checks and stops sandboxes there. Adding a provider means one adapter file and an
// entry in SANDBOX_ADAPTERS (./index.ts).
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";

/** The sandbox to start for one job, in terms any provider can map to its own API. */
export interface SandboxSpec {
  // The one-job JIT runner config the sandbox's runner starts with.
  jitConfig: string;
  cpus: number;
  memoryMiB: number;
  // The provider ends the sandbox after this long, job included.
  timeoutMs: number;
  // The job can run Docker inside the sandbox.
  docker: boolean;
  // Keep the directories the job's cache action names between jobs, per repo. `save`: this job may
  // write the repo's cache back (the default branch, decided by the API). `branch`: the job's
  // branch, set when it may write that branch's own cache instead.
  cache: { save: boolean; branch: string | null } | null;
  workspaceId: string;
  jobId: number;
  repo: string;
  // The job's workflow run, for providers that log it (src/sandboxes/provider-api.ts).
  runId?: number;
  runAttempt?: number;
}

export type SandboxFailure = {
  ok: false;
  // auth: the provider refused the workspace's credentials. full: the workspace's pool is at its
  // limit, so the start is tried again shortly. error: anything else.
  reason: "auth" | "full" | "error";
  message: string;
};

// rate: the price-file rate the provider said it bills the runner at (Provider API providers).
export type SandboxStart =
  | { ok: true; sandboxId: string; running?: number; rate?: string }
  | SandboxFailure;

// Why a runner is stopped before it ended by itself, for providers that take a reason.
export type StopReason = "not_online" | "job_cancelled" | "job_taken";
// exitCode is null while the sandbox runs.
export type SandboxStatus = { ok: true; exitCode: number | null } | SandboxFailure;

export interface SandboxAdapter<Account = unknown> {
  id: SandboxProviderId;
  // Whether the workspace connected the provider, read cheaply for every pick.
  connected(db: Db, workspaceId: string, env: Env): Promise<boolean>;
  // The most sandboxes the workspace's jobs may run at once, or null when it hasn't connected the
  // provider. Read cheaply for every pick, which skips a full pool when a later step can take the job.
  limit(db: Db, workspaceId: string, env: Env): Promise<number | null>;
  // The workspace's credentials and limits, or null when it hasn't connected the provider.
  account(env: Env, db: Db, workspaceId: string): Promise<Account | null>;
  start(env: Env, account: Account, spec: SandboxSpec): Promise<SandboxStart>;
  status(
    env: Env,
    account: Account,
    sandbox: { workspaceId: string; sandboxId: string },
  ): Promise<SandboxStatus>;
  stop(
    env: Env,
    account: Account,
    sandbox: { workspaceId: string; sandboxId: string; reason?: StopReason },
  ): Promise<void>;
  // What the runner used, as the provider reports it, for providers that bill RelayRunner per
  // runner (src/sandboxes/provider-api.ts). Null while it can't be read.
  usage?(
    env: Env,
    account: Account,
    sandbox: { workspaceId: string; sandboxId: string },
  ): Promise<unknown>;
}
