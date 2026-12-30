import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clearRepoFiles } from "../github/github-api.ts";
import { clearInstallationTokens, keepInstallationToken } from "../github/github-app.ts";
import { createTestEnv } from "../testing.ts";
import { LintRunner } from "./lint-runner.ts";
import { memoryState } from "./test-state.ts";

// Before each one too: test files share a process, and another file may have cached this repo's.
beforeEach(clearCaches);
afterEach(() => {
  vi.unstubAllGlobals();
  clearCaches();
});

function clearCaches() {
  clearInstallationTokens();
  clearRepoFiles();
}

const work = { installationId: 7, repo: "acme/app", headSha: "abc" };

// GitHub as the Checks App sees it. `fail` counts down the requests to answer with a 502, and
// `hang` leaves the commit download unanswered, as when a deploy resets the object mid-lint.
function github({ failOpen = "", failFinishes = 0, hang = false } = {}) {
  const runs: { name: string; status: string; conclusion?: string }[] = [];
  const calls = { finishes: 0, downloads: 0 };
  const reading = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });
    if (pathname.endsWith(".github/relayrunner.yml"))
      return new Response("checks:\n  lint: [oxlint, typos]\n");
    if (pathname.includes("/contents/")) return new Response("", { status: 404 });
    if (pathname.endsWith("/check-runs")) {
      if (body.name === failOpen) return new Response("bad gateway", { status: 502 });
      return Response.json({ id: runs.push({ name: body.name, status: body.status }) - 1 });
    }
    if (pathname.includes("/check-runs/")) {
      if (++calls.finishes <= failFinishes) return new Response("bad gateway", { status: 502 });
      Object.assign(runs[Number(pathname.split("/").pop())]!, body, { output: undefined });
      return Response.json({});
    }
    if (pathname.includes("/tarball/")) {
      calls.downloads++;
      reading.resolve();
      return hang ? new Promise<Response>(() => {}) : new Response("x");
    }
    throw new Error(`unexpected ${pathname}`);
  });
  return { runs, calls, reading: reading.promise };
}

// A lint container that answers with these results.
const lintContainer = (results: object[]) => ({
  running: true,
  getTcpPort: () => ({ fetch: async () => Response.json({ results }) }),
  destroy: async () => undefined,
});

async function lintRunner(
  env: Parameters<typeof createTestEnv>[0] = {},
  // Enough of a container for a lint to get as far as reading the commit.
  container: object = { running: false },
) {
  keepInstallationToken(7, {
    token: "t",
    githubId: 7,
    checkedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  });
  const state = memoryState();
  const ctx = { ...state.ctx, container };
  const testEnv = await createTestEnv(env);
  // Each call is a new instance over the same storage, as after a reset.
  const runner = () => new LintRunner(ctx as never, testEnv);
  // Fires the alarm until none is set, as the runtime would over time.
  const fireAlarms = async () => {
    while (state.alarm() !== null) {
      await state.ctx.storage.deleteAlarm();
      await runner()
        .alarm()
        .catch(() => undefined);
    }
  };
  return { runner, fireAlarms };
}

const unfinished = (runs: { status: string }[]) => runs.filter((run) => run.status !== "completed");

describe("LintRunner check runs", () => {
  test("finishes the ones that opened when another fails to open", async () => {
    const { runs } = github({ failOpen: "Lint / oxlint" });
    const { runner, fireAlarms } = await lintRunner();
    await runner().start(work);
    await fireAlarms();
    expect(runs).toEqual([expect.objectContaining({ name: "Lint / typos" })]);
    expect(unfinished(runs)).toEqual([]);
  });

  test("finishes one later when GitHub fails to finish it, without linting again", async () => {
    const { runs, calls } = github({ failFinishes: 1 });
    const { runner, fireAlarms } = await lintRunner();
    await runner().start(work);
    await fireAlarms();
    expect(runs).toHaveLength(2);
    expect(unfinished(runs)).toEqual([]);
    expect(calls).toEqual({ finishes: 3, downloads: 1 });
  });

  test("reports what lint found when it finishes one later", async () => {
    const { runs, calls } = github({ failFinishes: 2 });
    const result = { problems: [], durationMs: 1 };
    const container = lintContainer([
      { ...result, tool: "oxlint", status: "failed", total: { error: 1, warning: 0, notice: 0 } },
      { ...result, tool: "typos", status: "passed", total: { error: 0, warning: 0, notice: 0 } },
    ]);
    const { runner, fireAlarms } = await lintRunner({}, container);
    await runner().start(work);
    await fireAlarms();
    expect(calls.finishes).toBe(4);
    expect(Object.fromEntries(runs.map((run) => [run.name, run.conclusion]))).toEqual({
      "Lint / oxlint": "failure",
      "Lint / typos": "success",
    });
  });

  test("gives up finishing after a few tries", async () => {
    const { calls } = github({ failFinishes: Infinity });
    const { runner, fireAlarms } = await lintRunner();
    await runner().start(work);
    await fireAlarms();
    // Two runs: the lint's own try, then five more each.
    expect(calls.finishes).toBe(12);
  });

  test("finishes them after a reset mid-lint, without linting again", async () => {
    const { runs, calls, reading } = github({ hang: true });
    const { runner, fireAlarms } = await lintRunner();
    await runner().start(work);
    void runner().alarm();
    await reading;
    await fireAlarms();
    expect(runs.map((run) => run.conclusion)).toEqual(["neutral", "neutral"]);
    expect(calls.downloads).toBe(1);
  });

  test("finishes a native job's check runs after a reset mid-lint", async () => {
    const { runs, reading } = github({ hang: true });
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const { runner, fireAlarms } = await lintRunner({
      env: {
        CONTAINER_RUNNER_ORGS: "acme",
        GITHUB_CHECKS_APP_PRIVATE_KEY: {
          get: async () => key.export({ type: "pkcs8", format: "pem" }) as string,
        },
      },
    });
    void runner().lintJob(work, ["oxlint"], [], "job-token");
    await reading;
    await fireAlarms();
    expect(runs.map((run) => run.conclusion)).toEqual(["neutral"]);
  });
});
