import { beforeEach, describe, expect, test, vi } from "vitest";
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { balancePoolPick, gatePoolSteps } from "./balance-pool.ts";
import type { WalkOrder } from "./routing.ts";

const job = {
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 9,
  repo: "acme/app",
  runId: 100,
  runAttempt: 1,
  routeId: "0123456789ab",
};
const label = "relayrunner-balance-4cpu-0123456789ab";
const listed = (id: string, balance: boolean) =>
  ({ id, methods: { balance } }) as unknown as CatalogProvider;

describe("balancePoolPick", () => {
  let env: Env;
  let db: Db;
  const route = vi.fn();
  const fits = vi.fn();
  const reachable = vi.fn();
  const pick = (catalog: CatalogProvider[] = []) =>
    balancePoolPick(env, db, job, 4, catalog, {
      route,
      fits,
      reachable,
      providers: ["mock", "groundbox"],
    });

  beforeEach(async () => {
    env = await createTestEnv();
    db = createDb(env.DB);
    route.mockReset().mockResolvedValue({ ok: true });
    fits.mockReset().mockResolvedValue(true);
    reachable.mockReset().mockResolvedValue({});
  });

  test("answers a label that names no provider, with every one it can reach", async () => {
    expect(await pick()).toBe(label);
    expect(route).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "balance", pool: ["mock", "groundbox"], label, cpus: 4 }),
    );
  });

  test("leaves out a provider with no key, and one whose Balance method is off", async () => {
    reachable.mockImplementation(async (_env, _db, provider) => provider === "mock" || null);
    await pick();
    expect(route).toHaveBeenLastCalledWith(expect.objectContaining({ pool: ["mock"] }));
    expect(await pick([listed("mock", false)])).toBeNull();
    expect(route).toHaveBeenCalledTimes(1);
  });

  test("skips the step without routing when there's no balance", async () => {
    fits.mockResolvedValue(false);
    expect(await pick()).toEqual({ refused: { outcome: "balance_low" } });
    expect(route).not.toHaveBeenCalled();
  });

  test("skips the step when the pool is full", async () => {
    const refused = { outcome: "full", code: "pool_full" };
    route.mockResolvedValue({ ok: false, refused });
    expect(await pick()).toEqual({ refused });
  });
});

describe("gatePoolSteps", () => {
  const order: WalkOrder = { steps: [{ key: "balance" }, { key: "github" }] };

  test("skips the pool's step in a workspace without the flag", async () => {
    expect(await gatePoolSteps(order, async () => false)).toEqual({
      steps: [{ key: "balance", methodDisabled: true }, { key: "github" }],
    });
    expect(await gatePoolSteps(order, async () => true)).toBe(order);
  });

  test("reads no flag for an order without the pool", async () => {
    const on = vi.fn();
    await gatePoolSteps({ steps: [{ key: "github" }] }, on);
    expect(on).not.toHaveBeenCalled();
  });
});
