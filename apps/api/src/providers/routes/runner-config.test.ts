import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import { isConfigToken, jitConfigSource } from "../compute/jit-config-source.ts";

const { app } = await import("../../app.ts");

const label = "relayrunner-mock-2cpu-a1b2c3d4e5f6";

describe("GET /api/runner-config/:label", () => {
  const takeJitConfig = vi.fn();
  const getByName = vi.fn(() => ({ takeJitConfig }));
  let env: Env;

  beforeEach(async () => {
    takeJitConfig.mockReset().mockResolvedValue("jit-secret");
    getByName.mockClear();
    env = { ...(await createTestEnv()), PROVIDER_RUNNER: { getByName } } as unknown as Env;
  });

  const read = (url: string, token?: string) =>
    app.request(url, token ? { headers: { authorization: `Bearer ${token}` } } : {}, env);

  test("answers the config to the machine holding the lease's token", async () => {
    const { url, token } = jitConfigSource(env, label);
    expect(isConfigToken(token)).toBe(true);
    expect(url).not.toContain(token);
    const response = await read(url, token);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("jit-secret");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(getByName).toHaveBeenCalledWith(label);
    expect(takeJitConfig).toHaveBeenCalledWith(token);
  });

  test("answers 404 once the config was read, or for a token that isn't the lease's", async () => {
    takeJitConfig.mockResolvedValue(null);
    const { url, token } = jitConfigSource(env, label);
    const response = await read(url, token);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("jit-secret");
  });

  test("doesn't wake an object for a missing token or a label no Router answered", async () => {
    const { url, token } = jitConfigSource(env, label);
    expect((await read(url)).status).toBe(404);
    expect((await read(url, "rcfg_short")).status).toBe(404);
    expect((await read(jitConfigSource(env, "ubuntu-latest").url, token)).status).toBe(404);
    expect(getByName).not.toHaveBeenCalled();
  });
});
