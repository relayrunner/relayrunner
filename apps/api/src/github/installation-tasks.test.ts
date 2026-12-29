import { describe, expect, test, vi } from "vitest";
import { isNull } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { enqueueJobRollups } from "../ingest/job-rollup.ts";
import { recordOutcomes } from "../operator/health-issues.ts";
import { createTestEnv, createWorkspace, signIn, useInstallation } from "../testing.ts";
import {
  enqueueInstallationTasks,
  INSTALLATION_TASK_QUEUE,
  type InstallationTask,
} from "./installation-queue.ts";
import { handleInstallationTaskBatch, ONE_OFF_ATTEMPTS } from "./installation-tasks.ts";

const sweep = (installationId: number): InstallationTask => ({
  kind: "pick-sweep",
  installationId,
  scopes: [{ kind: "org", org: `org-${installationId}` }],
});

describe("enqueueInstallationTasks", () => {
  test("sends at most 100 messages per batch", async () => {
    const sizes: number[] = [];
    const env = {
      INSTALLATION_TASKS: {
        sendBatch: async (messages: unknown[]) => void sizes.push(messages.length),
      },
    } as unknown as Env;
    await enqueueInstallationTasks(
      env,
      Array.from({ length: 250 }, (_, i) => sweep(i)),
    );
    expect(sizes).toEqual([100, 100, 50]);
  });
});

describe("handleInstallationTaskBatch", () => {
  test("acks a task that logged its own failure, so the next cron run repeats it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: { get: async () => Promise.reject(new Error("no key")) },
    } as unknown as Env;
    const ack = vi.fn();
    const retry = vi.fn();
    await handleInstallationTaskBatch(
      {
        queue: INSTALLATION_TASK_QUEUE,
        messages: [{ body: sweep(1), attempts: 1, ack, retry }],
      } as unknown as MessageBatch<InstallationTask>,
      env,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  const failingEnv = {
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: { get: async () => Promise.reject(new Error("no key")) },
  } as unknown as Env;
  const digest: InstallationTask = { kind: "weekly-digest", workspaceId: "w1", from: 0 };

  async function deliver(task: InstallationTask, attempts: number) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ack = vi.fn();
    const retry = vi.fn();
    await handleInstallationTaskBatch(
      {
        queue: INSTALLATION_TASK_QUEUE,
        messages: [{ body: task, attempts, ack, retry }],
      } as unknown as MessageBatch<InstallationTask>,
      failingEnv,
    );
    return { ack, retry };
  }

  test("retries a weekly digest that threw, with backoff", async () => {
    const { ack, retry } = await deliver(digest, 2);
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  });

  test("drops a weekly digest after its last try", async () => {
    const { ack, retry } = await deliver(digest, ONE_OFF_ATTEMPTS);
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  describe("when the installation was uninstalled", () => {
    const rollup = (installationId: number): InstallationTask => ({
      kind: "job-rollup",
      installationId,
    });
    async function run(env: Env, task: InstallationTask, attempts: number) {
      const ack = vi.fn();
      const retry = vi.fn();
      const messages = [{ body: task, attempts, ack, retry }];
      await handleInstallationTaskBatch(
        { queue: INSTALLATION_TASK_QUEUE, messages } as unknown as MessageBatch<InstallationTask>,
        env,
      );
      return { ack, retry };
    }
    const openIssues = (env: Env) =>
      createDb(env.DB)
        .select({ key: schema.healthIssue.key })
        .from(schema.healthIssue)
        .where(isNull(schema.healthIssue.clearedAt));

    test("drops its queued task, and clears the failures it had", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      error.mockClear();
      const env = await createTestEnv();
      await recordOutcomes(createDb(env.DB), [
        { key: "task:job-rollup:71", kind: "task", error: new Error("failed") },
      ]);
      const { ack, retry } = await run(env, rollup(71), 1);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(await openIssues(env)).toEqual([]);
    });

    test("drops it too when the workspace stayed, inactive", async () => {
      const env = await createTestEnv();
      await install(env, 74);
      await env.DB.prepare("update github_installation set uninstalled_at = 1 where id = 74").run();
      await env.DB.prepare("drop table job_rollup_state").run();
      const { ack, retry } = await run(env, rollup(74), 1);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(await openIssues(env)).toEqual([]);
    });

    test("an installed org's failing task is still retried and counted", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = await createTestEnv();
      await install(env, 72);
      await env.DB.prepare("drop table job_rollup_state").run();
      const { ack, retry } = await run(env, rollup(72), 1);
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledOnce();
      expect(await openIssues(env)).toEqual([{ key: "task:job-rollup:72" }]);
    });

    test("an org that reinstalls is checked again", async () => {
      const env = await createTestEnv();
      const sent: unknown[] = [];
      const queued = {
        ...env,
        INSTALLATION_TASKS: {
          send: async (body: unknown) => void sent.push(body),
          sendBatch: async (batch: { body: unknown }[]) =>
            void sent.push(...batch.map(({ body }) => body)),
        },
      } as unknown as Env;
      await run(queued, rollup(73), 1);
      await enqueueJobRollups(queued);
      expect(sent).toEqual([]);

      await install(env, 73);
      const { cookie } = await signIn(env);
      const { workspace } = await createWorkspace(env, cookie, "Back", "back");
      await useInstallation(env, workspace.id, 73);
      await enqueueJobRollups(queued);
      expect(sent).toContainEqual(rollup(73));
      await run(queued, rollup(73), 1);
      const built = await createDb(env.DB).select().from(schema.jobRollupState);
      expect(built.map((row) => row.installationId)).toContain(73);
    });
  });
});

const install = (env: Env, id: number) =>
  createDb(env.DB)
    .insert(schema.githubInstallation)
    .values({ id, accountId: id, accountLogin: `org-${id}`, accountType: "Organization" });
