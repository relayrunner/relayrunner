import { beforeAll, describe, expect, test, vi } from "vitest";
import type { LauncherRequest, LauncherResponse } from "@relayrunner/modal-launcher/protocol";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import * as testing from "../../testing.ts";
import { modalAccount } from "./modal-connection.ts";
import {
  branchCachesVolumeName,
  FULL_WAIT_MS,
  repoCacheVolumeName,
  retryWhenFull,
} from "../../routing/modal-runner.ts";
import { modalStart } from "../../sandboxes/modal.ts";
import type { SandboxSpec } from "../../sandboxes/adapter.ts";
import { cacheSaveScope } from "../../routing/sandbox-runner.ts";
import { sandboxCpus, sandboxLabel, sandboxOfLabels } from "@relayrunner/providers/sandbox";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
let env: Env;

// The Flagship binding with `provider-modal` on, or off.
const flags = (on: boolean) => ({ getBooleanValue: async () => on }) as unknown as Flagship;

// A stand-in Modal launcher: accepts the token secret "as-good", refuses any other, and knows one
// Image, "team-ci".
function stubLauncher() {
  const calls: LauncherRequest[] = [];
  const run = vi.fn(async (request: LauncherRequest): Promise<LauncherResponse> => {
    calls.push(request);
    if (request.credentials.tokenSecret !== "as-good")
      return { ok: false, reason: "auth", message: "UNAUTHENTICATED: invalid token" };
    if (request.kind === "verify" && request.image && request.image !== "team-ci")
      return {
        ok: false,
        reason: "image",
        message: `Your Modal account has no Image named ${request.image}.`,
      };
    if (request.kind === "environments")
      return {
        ok: true,
        environments: [
          { name: "main", default: true },
          { name: "ci", default: false },
        ],
      };
    if (request.kind === "images")
      return {
        ok: true,
        images:
          request.credentials.environment === "ci"
            ? [{ name: "team-ci:v2", updatedAt: 1796700000 }]
            : [],
      };
    return { ok: true, appId: "ap-123" };
  });
  const namespace = { getByName: () => ({ run }) };
  return { calls, namespace: namespace as unknown as Env["MODAL_LAUNCHER"] };
}

beforeAll(async () => {
  env = await testing.createTestEnv({ env: { PROVIDER_TOKEN_KEY: { get: async () => KEY } } });
});

async function owner() {
  const { cookie } = await testing.signIn(env);
  return testing.createWorkspace(env, cookie, "Acme", `acme-${crypto.randomUUID().slice(0, 8)}`);
}

describe("Settings › Providers › Modal", () => {
  test("doesn't exist while the flag is off", async () => {
    const { cookie } = await owner();
    const res = await testing.call({ ...env, FLAGS: flags(false) }, "/modal", cookie);
    expect(res.status).toBe(404);
  });

  test("checks the token with Modal, saves it sealed, and never shows the secret", async () => {
    const { cookie, workspace } = await owner();
    const launcher = stubLauncher();
    const on = { ...env, FLAGS: flags(true), MODAL_LAUNCHER: launcher.namespace };

    const refused = await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", tokenSecret: "as-bad", maxSandboxes: 5 },
      "PUT",
    );
    expect(refused.status).toBe(400);

    const saved = await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", tokenSecret: "as-good", maxSandboxes: 3 },
      "PUT",
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      connected: true,
      tokenId: "ak-1",
      secretHint: "good",
      environment: null,
      image: null,
      imageSource: null,
      maxSandboxes: 3,
    });
    expect(launcher.calls.at(-1)).toEqual({
      kind: "verify",
      credentials: { tokenId: "ak-1", tokenSecret: "as-good" },
      image: null,
      imageSource: null,
    });

    const db = createDb(env.DB);
    const [row] = await db
      .select()
      .from(schema.modalConnection)
      .where(eq(schema.modalConnection.workspaceId, workspace.id));
    expect(row!.tokenSecret).not.toContain("as-good");
    expect(await modalAccount(env, db, workspace.id)).toEqual({
      credentials: { tokenId: "ak-1", tokenSecret: "as-good" },
      image: null,
      imageSource: null,
      maxSandboxes: 3,
    });
  });

  test("saves a base image the account has, and refuses one it doesn't", async () => {
    const { cookie, workspace } = await owner();
    const on = { ...env, FLAGS: flags(true), MODAL_LAUNCHER: stubLauncher().namespace };
    const save = (image: string) =>
      testing.call(
        on,
        "/modal",
        cookie,
        { tokenId: "ak-1", tokenSecret: "as-good", image, maxSandboxes: 5 },
        "PUT",
      );
    const missing = await save("nope");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({
      error: { code: "INVALID_REQUEST", message: "Your Modal account has no Image named nope." },
    });
    const saved = await save("team-ci");
    expect(await saved.json()).toMatchObject({ image: "team-ci" });
    expect(await modalAccount(env, createDb(env.DB), workspace.id)).toMatchObject({
      image: "team-ci",
    });
  });

  test("keeps the saved secret when a change leaves it blank, and removes it", async () => {
    const { cookie, workspace } = await owner();
    const launcher = stubLauncher();
    const on = { ...env, FLAGS: flags(true), MODAL_LAUNCHER: launcher.namespace };
    await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", tokenSecret: "as-good", maxSandboxes: 5 },
      "PUT",
    );
    const changed = await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", environment: "ci", maxSandboxes: 2 },
      "PUT",
    );
    expect(await changed.json()).toMatchObject({ environment: "ci", maxSandboxes: 2 });
    expect(launcher.calls.at(-1)).toEqual({
      kind: "verify",
      credentials: { tokenId: "ak-1", tokenSecret: "as-good", environment: "ci" },
      image: null,
      imageSource: null,
    });

    const removed = await testing.call(on, "/modal", cookie, undefined, "DELETE");
    expect(await removed.json()).toMatchObject({ connected: false });
    expect(await modalAccount(env, createDb(env.DB), workspace.id)).toBeNull();
  });
});

describe("Settings › Providers › Modal pickers", () => {
  test("lists the account's environments and the Images in one, with the saved token", async () => {
    const { cookie } = await owner();
    const launcher = stubLauncher();
    const on = { ...env, FLAGS: flags(true), MODAL_LAUNCHER: launcher.namespace };
    const before = await testing.call(on, "/modal/environments", cookie);
    expect(before.status).toBe(400);

    await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", tokenSecret: "as-good", environment: "ci", maxSandboxes: 5 },
      "PUT",
    );
    const environments = await testing.call(on, "/modal/environments", cookie);
    expect(await environments.json()).toEqual({
      items: [
        { name: "main", default: true },
        { name: "ci", default: false },
      ],
    });
    // The saved environment, unless another is asked for.
    const saved = await testing.call(on, "/modal/images", cookie);
    expect(await saved.json()).toEqual({ items: [{ name: "team-ci:v2", updatedAt: 1796700000 }] });
    expect(launcher.calls.at(-1)).toEqual({
      kind: "images",
      credentials: { tokenId: "ak-1", tokenSecret: "as-good", environment: "ci" },
    });
    const other = await testing.call(on, "/modal/images?environment=main", cookie);
    expect(await other.json()).toEqual({ items: [] });
    expect(launcher.calls.at(-1)).toMatchObject({ credentials: { environment: "main" } });
  });

  test("saves where the image points, and starts jobs from it", async () => {
    const { cookie, workspace } = await owner();
    const launcher = stubLauncher();
    const on = { ...env, FLAGS: flags(true), MODAL_LAUNCHER: launcher.namespace };
    const saved = await testing.call(
      on,
      "/modal",
      cookie,
      {
        tokenId: "ak-1",
        tokenSecret: "as-good",
        image: "team-ci",
        imageSource: "modal",
        maxSandboxes: 5,
      },
      "PUT",
    );
    expect(await saved.json()).toMatchObject({ image: "team-ci", imageSource: "modal" });
    expect(launcher.calls.at(-1)).toMatchObject({ image: "team-ci", imageSource: "modal" });
    const account = await modalAccount(env, createDb(env.DB), workspace.id);
    expect(account).toMatchObject({ image: "team-ci", imageSource: "modal" });
    const spec = { repo: "acme/app", docker: false, cache: null } as unknown as SandboxSpec;
    expect(modalStart(spec, account!.image, account!.imageSource).image).toEqual({
      runner: "team-ci",
      source: "modal",
    });
    expect(modalStart(spec, null, "modal").image).toEqual({ runner: null });

    // No image: no source kept.
    const cleared = await testing.call(
      on,
      "/modal",
      cookie,
      { tokenId: "ak-1", imageSource: "registry", maxSandboxes: 5 },
      "PUT",
    );
    expect(await cleared.json()).toMatchObject({ image: null, imageSource: null });
  });
});

describe("Modal runner decisions", () => {
  test("finds the sandbox provider a job's labels ask for, and the size the Router chose", () => {
    // Only the Router sends jobs to a sandbox provider: a workflow can't name one itself.
    expect(sandboxOfLabels(["relayrunner-modal"])).toBeNull();
    expect(sandboxOfLabels(["ubuntu-latest", "RelayRunner-Modal-2cpu-A1B2C3D4"])?.cpus).toBe(2);
    const label = sandboxLabel("modal", 4, "a1b2c3d4e5f6");
    expect(label).toBe("relayrunner-modal-4cpu-a1b2c3d4e5f6");
    expect(sandboxOfLabels([label])).toEqual({ provider: "modal", label, cpus: 4 });
    expect(sandboxOfLabels(["relayrunner-container"])).toBeNull();
    expect(sandboxOfLabels(["relayrunner-modal-anything"])).toBeNull();
    expect(sandboxOfLabels(["relayrunner"])).toBeNull();
  });

  test("sizes a job within what the provider has, on Linux x64 only", () => {
    expect(sandboxCpus("modal", undefined)).toBe(2);
    expect(sandboxCpus("modal", 1)).toBe(2);
    expect(sandboxCpus("modal", 8)).toBe(8);
    expect(sandboxCpus("modal", 32)).toBeNull();
    expect(sandboxCpus("modal", 2, "arm")).toBeNull();
    expect(sandboxCpus("modal", 2, "macos")).toBeNull();
  });

  test("the default branch saves the repo's cache, other branches their own, PRs and forks nothing", () => {
    const run = (event: string, branch: string | null, from = "acme/app") => ({
      event,
      head_branch: branch,
      head_repository: { full_name: from },
      repository: { full_name: "acme/app" },
    });
    expect(cacheSaveScope(run("push", "main"), "main", "acme/app")).toBe("main");
    expect(cacheSaveScope(run("schedule", "main"), "main", "Acme/App")).toBe("main");
    expect(cacheSaveScope(run("workflow_dispatch", "main"), "main", "acme/app")).toBe("main");
    expect(cacheSaveScope(run("push", "feature"), "main", "acme/app")).toBe("branch");
    expect(cacheSaveScope(run("workflow_dispatch", "feature"), "main", "acme/app")).toBe("branch");
    expect(cacheSaveScope(run("push", null), "main", "acme/app")).toBeNull();
    expect(cacheSaveScope(run("pull_request", "main"), "main", "acme/app")).toBeNull();
    expect(cacheSaveScope(run("pull_request", "feature"), "main", "acme/app")).toBeNull();
    expect(cacheSaveScope(run("pull_request_target", "main"), "main", "acme/app")).toBeNull();
    expect(cacheSaveScope(run("push", "main", "fork/app"), "main", "acme/app")).toBeNull();
  });

  test("a routed job gets the VM runtime, the runner image on the workspace's base, and the repo's cache Volume", () => {
    const spec: SandboxSpec = {
      jitConfig: "jit",
      cpus: 4,
      memoryMiB: 8192,
      timeoutMs: 1,
      docker: true,
      cache: { save: false, branch: null },
      workspaceId: "w",
      jobId: 1,
      repo: "acme/app",
    };
    expect(modalStart(spec)).toEqual({
      image: { runner: null },
      runtime: "vm",
      cacheVolume: { name: "relayrunner-repo-cache-acme--app", readOnly: true },
    });
    expect(modalStart({ ...spec, cache: { ...spec.cache!, save: true } })).toMatchObject({
      cacheVolume: { name: "relayrunner-repo-cache-acme--app", readOnly: false },
    });
    // A branch job reads the repo's cache and writes its branch's own, on a Volume of their own.
    expect(modalStart({ ...spec, cache: { ...spec.cache!, branch: "feature/x" } })).toMatchObject({
      cacheVolume: {
        name: "relayrunner-repo-cache-acme--app",
        readOnly: true,
        branches: { name: "relayrunner-branch-caches-acme--app", branch: "feature/x" },
      },
    });
    expect(modalStart(spec, "team-ci")).toMatchObject({ image: { runner: "team-ci" } });
    expect(modalStart({ ...spec, docker: false, cache: null })).toEqual({
      image: { runner: null },
    });
  });

  test("names each repo's cache Volumes so a Modal account's owner can tell what they are", () => {
    expect(repoCacheVolumeName("Acme/App")).toBe("relayrunner-repo-cache-acme--app");
    expect(branchCachesVolumeName("acme/my_app.js")).toBe(
      "relayrunner-branch-caches-acme--my_app.js",
    );
    // Modal allows 64 characters: long names are cut and end in a hash, so they stay apart.
    const a = branchCachesVolumeName(`acme/${"x".repeat(60)}-one`);
    const b = branchCachesVolumeName(`acme/${"x".repeat(60)}-two`);
    expect(a).toHaveLength(64);
    expect(a).toMatch(/^relayrunner-branch-caches-acme--x+-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(a).toBe(branchCachesVolumeName(`Acme/${"x".repeat(60)}-one`));
  });

  test("waits out a full pool for a while, then gives up", () => {
    expect(retryWhenFull(0, 1_000)).toBe("retry");
    expect(retryWhenFull(0, FULL_WAIT_MS)).toBe("give_up");
  });
});
