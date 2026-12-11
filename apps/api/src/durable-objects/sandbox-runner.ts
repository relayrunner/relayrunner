import { DurableObject } from "cloudflare:workers";
import { type SandboxProviderId, SANDBOX_PROVIDERS } from "@relayrunner/providers/sandbox";
import { type RunnerState, WATCH_INTERVAL_MS, watchStep } from "../routing/container-runner.ts";
import { FULL_RETRY_MS, retryWhenFull } from "../routing/modal-runner.ts";
import {
  memoryFor,
  cacheSaveScope,
  type RunTrust,
  SANDBOX_TIMEOUT_MS,
  sandboxRunnerName,
} from "../routing/sandbox-runner.ts";
import { takeoverName } from "../routing/provider-takeover.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { getJson } from "../github/github-api.ts";
import { deleteRunner, runnerBusy, type RunnerScope } from "../github/runners-api.ts";
import { createDb } from "../db/index.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import { sandboxAdapter } from "../sandboxes/index.ts";
import type { SandboxSpec } from "../sandboxes/adapter.ts";
import { log } from "../log.ts";

// One queued job on a sandbox provider's label (packages/providers/src/sandbox.ts).
export interface SandboxWork {
  provider: SandboxProviderId;
  // The label the Router answered for this job.
  label: string;
  // The job's `runs-on` labels, which the runner registers with so GitHub hands it the job.
  labels: string[];
  // The size the Router chose.
  cpus: number;
  jobId: number;
  jobName: string;
  workflow: string | null;
  installationId: number;
  workspaceId: string;
  repo: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
  queuedAt: number;
}

interface Waiting extends SandboxWork {
  // When the first start was tried, for how long a full pool is waited out.
  firstTriedAt?: number;
}

interface Launched extends SandboxWork {
  runnerId: number;
  sandboxId: string;
  startedAt: number;
  scope: RunnerScope;
  // The rate a Provider API provider said it bills the runner at.
  rate?: string;
  // When GitHub first listed the runner busy with the job, for the usage log.
  busyAt?: number;
}

// Installation tokens last an hour. One is reused across checks for a bit less than that.
const TOKEN_REUSE_MS = 50 * 60_000;

// One per queued sandbox-provider job, addressed by job id. Mints a one-job JIT runner on the
// job's labels and has the provider's adapter (src/sandboxes) start a sandbox with it, in the
// workspace's own account. While the workspace's pool is full it tries again every 30 seconds.
// Once started, an alarm checks on the sandbox every minute, stops one that never got a job or ran
// too long, and deletes the runner if it's still registered.
//
// A job the Router sent here that can't get a sandbox (the provider refused, failed, or stayed
// full) is ended by a ProviderTakeover and its relay re-run, so the pick tries this provider last.
//
// The class is exported as ModalRunner too (src/index.ts): that's the name its Durable Object
// binding has had since Modal was the only provider, and renaming it would need a migration.
export class SandboxRunner extends DurableObject<Env> {
  private cachedToken?: { value: string; at: number };

  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: SandboxWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const usage = await this.ctx.storage.get<{ at: number; tries: number }>("usage");
    if (usage) {
      await this.readUsage(usage);
      return;
    }
    const launched = await this.ctx.storage.get<Launched>("launched");
    if (launched) return this.watch(launched);
    const work = await this.ctx.storage.get<Waiting>("work");
    if (work) await this.launch(work);
  }

  private async launch(work: Waiting) {
    const startedAt = Date.now();
    const db = createDb(this.env.DB);
    const adapter = sandboxAdapter(work.provider);
    const account = await adapter.account(this.env, db, work.workspaceId).catch(() => null);
    if (!account) {
      await this.ctx.storage.delete("work");
      return this.failed(work, `${SANDBOX_PROVIDERS[work.provider].name} isn't connected`);
    }
    let jit: { runnerId: number; encodedJitConfig: string } | undefined;
    let token: string | undefined;
    let scope: RunnerScope | undefined;
    try {
      token = await this.token(work.installationId);
      // On the job's repo like machine runners, so the org's runner groups never keep GitHub from
      // handing it the job. Falls back to the org's default group.
      const [minted, saves] = await Promise.all([
        mintRepoFirst(
          token,
          work.repo,
          { name: sandboxRunnerName(work.provider, work.jobId), labels: work.labels },
          {
            fallbackScope: () => installationRunnerScope(db, work.installationId, work.repo),
            log: { msg: "sandbox runner registered on the org", jobId: work.jobId },
          },
        ),
        this.cacheScope(token, work),
      ]);
      const save = saves?.scope === "main";
      scope = minted.scope;
      jit = minted.jit;
      const cpus = work.cpus;
      const spec: SandboxSpec = {
        jitConfig: jit.encodedJitConfig,
        cpus,
        memoryMiB: memoryFor(cpus),
        timeoutMs: SANDBOX_TIMEOUT_MS,
        // Routed jobs get Docker and the cache wherever the provider has them, so a workflow
        // that moves here from GitHub-hosted keeps working.
        docker: SANDBOX_PROVIDERS[work.provider].capabilities.docker,
        cache: SANDBOX_PROVIDERS[work.provider].capabilities.cache
          ? {
              save,
              branch: saves?.scope === "branch" ? saves.branch : null,
            }
          : null,
        workspaceId: work.workspaceId,
        jobId: work.jobId,
        repo: work.repo,
        runId: work.runId,
        runAttempt: work.runAttempt,
      };
      const started = await adapter.start(this.env, account, spec);
      if (!started.ok) {
        // An unused runner never lingers: the next try mints a fresh one.
        await deleteRunner(token, scope, jit.runnerId).catch(() => undefined);
        if (started.reason === "full") {
          const firstTriedAt = work.firstTriedAt ?? startedAt;
          if (retryWhenFull(firstTriedAt, startedAt) === "retry") {
            await this.ctx.storage.put("work", { ...work, firstTriedAt });
            await this.ctx.storage.setAlarm(startedAt + FULL_RETRY_MS);
            return logStep("full", work, { message: started.message });
          }
        }
        await this.ctx.storage.delete("work");
        return this.failed(work, started.message, { reason: started.reason });
      }
      const state: Launched = {
        ...work,
        runnerId: jit.runnerId,
        sandboxId: started.sandboxId,
        startedAt,
        scope,
        ...(started.rate && { rate: started.rate }),
      };
      await this.ctx.storage.delete("work");
      await this.ctx.storage.put("launched", state);
      await this.ctx.storage.setAlarm(Date.now() + WATCH_INTERVAL_MS);
      logStep("started", work, {
        runnerId: jit.runnerId,
        sandboxId: started.sandboxId,
        running: started.running,
        rate: started.rate,
        cpus,
        cacheSave: saves?.scope ?? "none",
        launchMs: Date.now() - startedAt,
      });
    } catch (error) {
      if (token && scope && jit) await deleteRunner(token, scope, jit.runnerId).catch(() => {});
      await this.ctx.storage.delete("work");
      await this.failed(work, errorMessage(error));
    }
  }

  // Which cache the job may write back, decided here rather than in the sandbox (cacheSaveScope):
  // the repo's, its branch's own, or none.
  private async cacheScope(token: string, work: SandboxWork) {
    try {
      const [run, repo] = await Promise.all([
        getJson<RunTrust>(token, `/repos/${work.repo}/actions/runs/${work.runId}`),
        getJson<{ default_branch: string }>(token, `/repos/${work.repo}`),
      ]);
      const scope = cacheSaveScope(run, repo.default_branch, work.repo);
      return scope ? { scope, branch: run.head_branch! } : null;
    } catch (error) {
      logStep("trust unavailable", work, { error: errorMessage(error) });
      return null;
    }
  }

  // A start that won't happen: the job is ended and its relay re-run, so the pick goes to the next
  // runner in the order.
  private async failed(work: SandboxWork, message: string, fields: Record<string, unknown> = {}) {
    logStep("error", work, { error: message, ...fields });
    await this.releaseSlot(work);
    await this.env.PROVIDER_TAKEOVER.getByName(takeoverName(work.jobId)).start({
      jobId: work.jobId,
      jobName: work.jobName,
      workflow: work.workflow,
      installationId: work.installationId,
      workspaceId: work.workspaceId,
      repo: work.repo,
      repositoryId: work.repositoryId,
      runId: work.runId,
      runAttempt: work.runAttempt,
      key: work.provider,
      label: work.label,
      queuedAt: work.queuedAt,
      failed: message,
    });
  }

  // Tells the workspace's Router the job is done with its sandbox, so its pool count frees the slot
  // (Router.sandboxPick).
  private async releaseSlot(work: SandboxWork) {
    await this.env.ROUTER.getByName(work.workspaceId)
      .releaseSandbox(work.label)
      .catch((error: unknown) =>
        logStep("status unavailable", work, { error: `slot not released: ${errorMessage(error)}` }),
      );
  }

  private async token(installationId: number) {
    const now = Date.now();
    if (!this.cachedToken || now - this.cachedToken.at > TOKEN_REUSE_MS)
      this.cachedToken = { value: await appInstallationToken(this.env, installationId), at: now };
    return this.cachedToken.value;
  }

  // Reads a Provider API runner's usage until it's final, then logs it beside RelayRunner's timing.
  private async readUsage(state: { at: number; tries: number }) {
    const finished = await this.ctx.storage.get<Launched & { endedAt: number; result: string }>(
      "finished",
    );
    if (!finished) {
      await this.ctx.storage.delete("usage");
      return;
    }
    const adapter = sandboxAdapter(finished.provider);
    const account = await adapter
      .account(this.env, createDb(this.env.DB), finished.workspaceId)
      .catch(() => null);
    const usage = (await adapter
      .usage?.(this.env, account, {
        workspaceId: finished.workspaceId,
        sandboxId: finished.sandboxId,
      })
      .catch((error: unknown) => {
        logStep("status unavailable", finished, { error: errorMessage(error) });
        return null;
      })) as { status?: string } | null | undefined;
    const tries = state.tries + 1;
    if (usage?.status !== "final" && tries < USAGE_READ_TRIES) {
      await this.ctx.storage.put("usage", { ...state, tries });
      await this.ctx.storage.setAlarm(Date.now() + USAGE_READ_EVERY_MS);
      return;
    }
    await this.ctx.storage.delete("usage");
    log.info("provider_api.usage", "provider runner usage", {
      provider: finished.provider,
      jobId: finished.jobId,
      workspaceId: finished.workspaceId,
      requestId: finished.sandboxId,
      quotedRate: finished.rate,
      usage,
      final: usage?.status === "final",
      tries,
      // RelayRunner's own view: from the start call to the end, and from busy to the end.
      lifetimeSeconds: Math.round((finished.endedAt - finished.startedAt) / 1000),
      busySeconds: finished.busyAt ? Math.round((finished.endedAt - finished.busyAt) / 1000) : null,
      result: finished.result,
    });
  }

  private async watch(launched: Launched) {
    const now = Date.now();
    const lifetimeMs = now - launched.startedAt;
    const adapter = sandboxAdapter(launched.provider);
    const account = await adapter
      .account(this.env, createDb(this.env.DB), launched.workspaceId)
      .catch(() => null);
    const sandbox = { workspaceId: launched.workspaceId, sandboxId: launched.sandboxId };
    // Unknown counts as running, so a provider hiccup doesn't end a job early; the lifetime limit
    // still applies.
    let running = true;
    if (account) {
      const status = await adapter.status(this.env, account, sandbox).catch((error) => ({
        ok: false as const,
        message: errorMessage(error),
      }));
      if (status.ok) running = status.exitCode === null;
      else logStep("status unavailable", launched, { error: status.message });
    }
    let token: string | undefined;
    let runner: RunnerState = "idle";
    try {
      token = await this.token(launched.installationId);
      if (running) {
        const busy = await runnerBusy(token, launched.scope, launched.runnerId);
        runner = busy === null ? "gone" : busy ? "busy" : "idle";
      }
    } catch (error) {
      logStep("status unavailable", launched, { error: errorMessage(error) });
    }
    const step = watchStep({ running, runner, startedAt: launched.startedAt, now });
    if (step === "wait") {
      if (runner === "busy" && !launched.busyAt)
        await this.ctx.storage.put("launched", { ...launched, busyAt: now });
      await this.ctx.storage.setAlarm(now + WATCH_INTERVAL_MS);
      return;
    }
    if (step !== "done" && account)
      await adapter
        .stop(this.env, account, {
          ...sandbox,
          reason: step === "stop_idle" && !launched.busyAt ? "not_online" : "job_taken",
        })
        .catch(() => undefined);
    if (token && runner !== "gone")
      await deleteRunner(token, launched.scope, launched.runnerId).catch(() => undefined);
    // `started` stays, so a late redelivery of the `queued` webhook doesn't launch again.
    await this.ctx.storage.delete("launched");
    await this.releaseSlot(launched);
    logStep("finished", launched, { result: step, runner, lifetimeMs });
    // A provider that bills RelayRunner per runner: read what it says the runner used, next to how
    // long RelayRunner saw it, so the two can be compared before any money depends on them.
    if (account && adapter.usage)
      await this.ctx.storage
        .put("usage", { at: now, tries: 0 })
        .then(() => this.ctx.storage.setAlarm(now + USAGE_READ_DELAY_MS));
    await this.ctx.storage.put("finished", { ...launched, endedAt: now, result: step });
  }
}

// How long after a runner ends its usage is first read, how often after that, and how many times.
// The guide gives providers 24 hours to make it final; the spike only waits an hour.
const USAGE_READ_DELAY_MS = 30_000;
const USAGE_READ_EVERY_MS = 5 * 60_000;
const USAGE_READ_TRIES = 12;

function logStep(
  step: "error" | "full" | "started" | "status unavailable" | "trust unavailable" | "finished",
  work: SandboxWork,
  fields: Record<string, unknown>,
) {
  const write =
    step === "error" ? log.error : step === "started" || step === "finished" ? log.info : log.warn;
  write("sandbox.step", `sandbox runner ${step}`, {
    step: step.replaceAll(" ", "_"),
    provider: work.provider,
    jobId: work.jobId,
    repo: work.repo,
    workspaceId: work.workspaceId,
    ...fields,
  });
}
