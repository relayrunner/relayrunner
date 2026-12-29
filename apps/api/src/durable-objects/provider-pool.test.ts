import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { ProviderPool, SLOT_FOR_MS } from "./provider-pool.ts";
import { memoryState } from "./test-state.ts";

vi.mock("../routing/balance-pool.ts", () => ({
  poolLimit: (provider: string) => ({ mock: 2, groundbox: 1 })[provider] ?? null,
}));

const full = { outcome: "full", code: "pool_full" };

describe("ProviderPool", () => {
  let state: ReturnType<typeof memoryState>;
  let pool: ProviderPool;
  const now = 1_000_000;
  const at = (ms: number) => vi.setSystemTime(ms);
  const take = (requestId: string, provider = "mock", limited = true) =>
    pool.take({ provider, requestId, workspaceId: "w1", limited });

  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    state = memoryState();
    pool = new ProviderPool(state.ctx as never, {} as Env);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("refuses a machine past the provider's limit until one is given back", async () => {
    expect(await take("a")).toBeNull();
    expect(await take("b")).toBeNull();
    expect(await take("c")).toEqual(full);
    expect(await take("d", "groundbox")).toBeNull();
    await pool.free("a");
    expect(await take("c")).toBeNull();
  });

  test("taking the same slot again counts it once", async () => {
    await take("a");
    await take("a");
    expect(await take("b")).toBeNull();
  });

  test("a lease outside the pool counts, and is never refused", async () => {
    await take("a", "mock", false);
    await take("b", "mock", false);
    expect(await take("c", "mock", false)).toBeNull();
    expect(await take("d")).toEqual(full);
  });

  test("drops a slot nobody gave back once its machine can't still be running", async () => {
    await take("a", "groundbox");
    at(now + SLOT_FOR_MS - 1);
    expect(await take("b", "groundbox")).toEqual(full);
    at(now + SLOT_FOR_MS);
    expect(await take("b", "groundbox")).toBeNull();
  });

  test("a provider that says it's full is skipped for the wait it names, across a restart", async () => {
    await pool.answered("mock", { outcome: "full", code: "no_capacity" }, 60);
    pool = new ProviderPool(state.ctx as never, {} as Env);
    expect(await take("a")).toEqual({ outcome: "full", code: "no_capacity" });
    at(now + 60_000);
    expect(await take("a")).toBeNull();
  });

  test("is closed only when every provider is, and says full before failing", async () => {
    for (let i = 0; i < 3; i++) await pool.answered("mock", { outcome: "no_answer" });
    expect(await pool.closed(["mock", "groundbox"])).toBeNull();
    expect(await pool.closed(["mock"])).toMatchObject({ outcome: "failed" });
    await take("a", "groundbox");
    expect(await pool.closed(["mock", "groundbox"])).toEqual(full);
    await pool.answered("mock", null);
    expect(await pool.closed(["mock", "groundbox"])).toBeNull();
  });
});
