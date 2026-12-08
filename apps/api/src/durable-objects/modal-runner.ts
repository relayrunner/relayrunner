import { DurableObject } from "cloudflare:workers";
import { type RunnerState, WATCH_INTERVAL_MS, watchStep } from "../routing/container-runner.ts";
import {
  FULL_RETRY_MS,
  MODAL_CPU,
  MODAL_LABEL,
  MODAL_MEMORY_MIB,
  MODAL_TIMEOUT_MS,
  modalOptions,
  modalRunnerName,
  retryWhenFull,
} from "../routing/modal-runner.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import type { PickWork } from "./pick-runner.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { deleteRunner, runnerBusy, type RunnerScope } from "../github/runners-api.ts";
import { createDb } from "../db/index.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import { modalAccount } from "../providers/connections/modal-connection.ts";
import { modalLauncher } from "./modal-launcher.ts";
import { log } from "../log.ts";

// labels: the job's `runs-on` labels, which pick the sandbox (modalOptions). Missing on work queued
// before they were passed, which then gets the plain runner image.
export type ModalWork = PickWork & { workspaceId: string; labels?: string[] };

interface Waiting extends ModalWork {
  // When the first start was tried, for how long a full pool is waited out.
  firstTriedAt?: number;
}

interface Launched extends ModalWork {
  runnerId: number;
  sandboxId: string;
  startedAt: number;
  scope: RunnerScope;
}

// Installation tokens last an hour. One is reused across checks for a bit less than that.
const TOKEN_REUSE_MS = 50 * 60_000;

// One per queued `runs-on: relayrunner-modal` job, addressed by job id. Mints a one-job JIT runner
// on that label and has the workspace's Modal launcher start a sandbox with it, in the workspace's
// own Modal account. While the workspace's pool is full it tries again every 30 seconds. Once
// started, an alarm checks on the sandbox every minute, stops one that never got a job or ran too
// long, and deletes the runner if it's still registered.
export class ModalRunner extends DurableObject<Env> {
  private cachedToken?: { value: string; at: number };

  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: ModalWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const launched = await this.ctx.storage.get<Launched>("launched");
    if (launched) return this.watch(launched);
    const work = await this.ctx.storage.get<Waiting>("work");
    if (work) await this.launch(work);
  }

  private async launch(work: Waiting) {
    const startedAt = Date.now();
    const db = createDb(this.env.DB);
    const launcher = modalLauncher(this.env, work.workspaceId);
    const account = await modalAccount(this.env, db, work.workspaceId).catch(() => null);
    if (!launcher || !account) {
      await this.ctx.storage.delete("work");
      return logStep("error", work, { error: "Modal isn't connected" });
    }
    let jit: { runnerId: number; encodedJitConfig: string } | undefined;
    let token: string | undefined;
    let scope: RunnerScope | undefined;
    try {
      token = await this.token(work.installationId);
      // On the job's repo like machine runners, so the org's runner groups (which repos, public or
      // not) never keep GitHub from handing it the job. Falls back to the org's default group.
      const minted = await mintRepoFirst(
        token,
        work.repo,
        { name: modalRunnerName(work.jobId), labels: work.labels ?? [MODAL_LABEL] },
        {
          fallbackScope: () => installationRunnerScope(db, work.installationId, work.repo),
          log: { msg: "modal runner registered on the org", jobId: work.jobId },
        },
      );
      scope = minted.scope;
      jit = minted.jit;
      const started = await launcher.run({
        kind: "start",
        credentials: account.credentials,
        workspaceId: work.workspaceId,
        jobId: work.jobId,
        jitConfig: jit.encodedJitConfig,
        ...modalOptions(work.labels ?? [], work.repo),
        cpu: MODAL_CPU,
        memoryMiB: MODAL_MEMORY_MIB,
        timeoutMs: MODAL_TIMEOUT_MS,
        maxSandboxes: account.maxSandboxes,
      });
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
        return logStep("error", work, { reason: started.reason, error: started.message });
      }
      const state: Launched = {
        ...work,
        runnerId: jit.runnerId,
        sandboxId: started.sandboxId,
        startedAt,
        scope,
      };
      await this.ctx.storage.delete("work");
      await this.ctx.storage.put("launched", state);
      await this.ctx.storage.setAlarm(Date.now() + WATCH_INTERVAL_MS);
      logStep("started", work, {
        runnerId: jit.runnerId,
        sandboxId: started.sandboxId,
        running: started.running,
        launchMs: Date.now() - startedAt,
      });
    } catch (error) {
      if (token && scope && jit) await deleteRunner(token, scope, jit.runnerId).catch(() => {});
      await this.ctx.storage.delete("work");
      logStep("error", work, { error: errorMessage(error) });
    }
  }

  private async token(installationId: number) {
    const now = Date.now();
    if (!this.cachedToken || now - this.cachedToken.at > TOKEN_REUSE_MS)
      this.cachedToken = { value: await appInstallationToken(this.env, installationId), at: now };
    return this.cachedToken.value;
  }

  private async watch(launched: Launched) {
    const now = Date.now();
    const lifetimeMs = now - launched.startedAt;
    const launcher = modalLauncher(this.env, launched.workspaceId);
    const account = await modalAccount(this.env, createDb(this.env.DB), launched.workspaceId).catch(
      () => null,
    );
    // Unknown counts as running, so a Modal hiccup doesn't end a job early; the lifetime limit
    // still applies.
    let running = true;
    if (launcher && account) {
      const status = await launcher.run({
        kind: "status",
        credentials: account.credentials,
        sandboxId: launched.sandboxId,
      });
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
      await this.ctx.storage.setAlarm(now + WATCH_INTERVAL_MS);
      return;
    }
    if (step !== "done" && launcher && account)
      await launcher
        .run({ kind: "stop", credentials: account.credentials, sandboxId: launched.sandboxId })
        .catch(() => undefined);
    if (token && runner !== "gone")
      await deleteRunner(token, launched.scope, launched.runnerId).catch(() => undefined);
    // `started` stays, so a late redelivery of the `queued` webhook doesn't launch again.
    await this.ctx.storage.delete("launched");
    logStep("finished", launched, { result: step, runner, lifetimeMs });
  }
}

function logStep(
  step: "error" | "full" | "started" | "status unavailable" | "finished",
  work: ModalWork,
  fields: Record<string, unknown>,
) {
  const write =
    step === "error" ? log.error : step === "started" || step === "finished" ? log.info : log.warn;
  write("modal.step", `modal runner ${step}`, {
    step: step.replace(" ", "_"),
    jobId: work.jobId,
    repo: work.repo,
    workspaceId: work.workspaceId,
    ...fields,
  });
}
