import { beforeAll, describe, expect, test, vi } from "vitest";
import type { LauncherRequest, LauncherResponse } from "@relayrunner/modal-launcher/protocol";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import * as testing from "../../testing.ts";
import { modalAccount } from "./modal-connection.ts";
import {
  FULL_WAIT_MS,
  MODAL_RUNNER_IMAGE,
  modalOptions,
  retryWhenFull,
  usesModalRunner,
} from "../../routing/modal-runner.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
let env: Env;

// The Flagship binding with `provider-modal` on, or off.
const flags = (on: boolean) => ({ getBooleanValue: async () => on }) as unknown as Flagship;

// A stand-in Modal launcher: accepts the token secret "as-good", refuses any other.
function stubLauncher() {
  const calls: LauncherRequest[] = [];
  const run = vi.fn(async (request: LauncherRequest): Promise<LauncherResponse> => {
    calls.push(request);
    if (request.credentials.tokenSecret !== "as-good")
      return { ok: false, reason: "auth", message: "UNAUTHENTICATED: invalid token" };
    return { ok: true, appId: "ap-123" };
  });
  const namespace = { getByName: () => ({ run }) };
  return { calls, namespace: namespace as unknown as Env["MODAL_LAUNCHER"] };
}

beforeAll(async () => {
  env = await testing.createTestEnv({
    env: { PROVIDER_TOKEN_KEY: { get: async () => KEY } },
  });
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
      maxSandboxes: 3,
    });
    expect(launcher.calls.at(-1)).toEqual({
      kind: "verify",
      credentials: { tokenId: "ak-1", tokenSecret: "as-good" },
    });

    const db = createDb(env.DB);
    const [row] = await db
      .select()
      .from(schema.modalConnection)
      .where(eq(schema.modalConnection.workspaceId, workspace.id));
    expect(row!.tokenSecret).not.toContain("as-good");
    expect(await modalAccount(env, db, workspace.id)).toEqual({
      credentials: { tokenId: "ak-1", tokenSecret: "as-good" },
      maxSandboxes: 3,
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
    });

    const removed = await testing.call(on, "/modal", cookie, undefined, "DELETE");
    expect(await removed.json()).toMatchObject({ connected: false });
    expect(await modalAccount(env, createDb(env.DB), workspace.id)).toBeNull();
  });
});

describe("Modal runner decisions", () => {
  test("only jobs that ask for relayrunner-modal", () => {
    expect(usesModalRunner(["relayrunner-modal"])).toBe(true);
    expect(usesModalRunner(["RelayRunner-Modal"])).toBe(true);
    expect(usesModalRunner(["relayrunner-container"])).toBe(false);
  });

  test("waits out a full pool for a while, then gives up", () => {
    expect(retryWhenFull(0, 1_000)).toBe("retry");
    expect(retryWhenFull(0, FULL_WAIT_MS)).toBe("give_up");
  });

  test("labels pick the image, runtime, Docker and a cache volume per repo", () => {
    expect(modalOptions(["relayrunner-modal"], "acme/app")).toEqual({ image: MODAL_RUNNER_IMAGE });
    expect(
      modalOptions(
        ["relayrunner-modal", "modal-image-ci-docker", "modal-vm", "modal-docker", "modal-cache"],
        "Acme/My.App",
      ),
    ).toEqual({
      image: { name: "ci-docker" },
      runtime: "vm",
      docker: true,
      volumes: { "/cache": "relayrunner-cache-acme--my.app" },
    });
  });
});
