import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import {
  beamFull,
  beamHeld,
  type BeamReading,
  readBeamAccount,
  vcpusUsed,
} from "./beam-account.ts";
import { sealToken } from "./provider-tokens.ts";

const LABEL = "beam-16vcpu-ubuntu-2404";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const reading = (changes: Partial<BeamReading> = {}): BeamReading => ({
  runners: { account: "acme", paused: false, running: 1, limit: 100 },
  vcpus: { used: 16, limit: 30 },
  outOfCredit: false,
  jobs: [],
  ...changes,
});

describe("beamHeld", () => {
  test("says when the account is paused or out of credit", () => {
    const paused = { account: "acme", paused: true, running: 0, limit: 100 };
    expect(beamHeld(reading())).toBeNull();
    expect(beamHeld(reading({ runners: paused }))).toEqual({ reason: "paused" });
    expect(beamHeld(reading({ outOfCredit: true }))).toEqual({ reason: "no_credit" });
  });

  test("never blocks on what Beam didn't say", () => {
    expect(beamHeld(null)).toBeNull();
    expect(beamHeld(reading({ runners: null, outOfCredit: null }))).toBeNull();
  });
});

describe("beamFull", () => {
  test("a job fits until the vCPUs are used up, counting the jobs just sent", () => {
    expect(beamFull(reading(), [], "beam-8vcpu-ubuntu-2404")).toBeNull();
    expect(beamFull(reading(), [], LABEL)).toEqual({
      used: 16,
      needs: 16,
      limit: 30,
      unit: "vcpus",
      plan: true,
    });
    const sent = ["beam-8vcpu-ubuntu-2404", "depot-ubuntu-24.04-16"];
    expect(beamFull(reading(), sent, "beam-4vcpu-ubuntu-2404")).toBeNull();
    expect(beamFull(reading(), sent, "beam-8vcpu-ubuntu-2404")).toMatchObject({ used: 24 });
  });

  test("the runner limit counts too", () => {
    const runners = { account: "acme", paused: false, running: 99, limit: 100 };
    const label = "beam-2vcpu-ubuntu-2404";
    expect(beamFull(reading({ runners }), [], label)).toBeNull();
    expect(beamFull(reading({ runners }), [label], label)).toEqual({
      used: 100,
      needs: 1,
      limit: 100,
      unit: "jobs",
      plan: true,
    });
  });

  test("takes the job when Beam didn't say", () => {
    expect(beamFull(reading({ vcpus: null, runners: null }), [], LABEL)).toBeNull();
  });
});

describe("vcpusUsed", () => {
  const jobs = (...sizes: number[]) =>
    sizes.map((size) => ({ label: `beam-${size}vcpu-ubuntu-2404`, done: false }));

  test("a job counts once, before and after its container is up", () => {
    expect(vcpusUsed([], jobs(16, 8, 16))).toBe(40);
    expect(vcpusUsed([16], jobs(16, 8, 16))).toBe(40);
    expect(vcpusUsed([16, 8], jobs(16, 8, 16))).toBe(40);
  });

  test("counts containers that aren't runners, and those of jobs that just finished", () => {
    expect(vcpusUsed([4, 0.5, 8], jobs(8))).toBe(12.5);
    expect(vcpusUsed([8], [{ label: "beam-8vcpu-ubuntu-2404", done: true }])).toBe(8);
    expect(vcpusUsed([], [])).toBe(0);
  });
});

describe("readBeamAccount", () => {
  let env: Env;
  const answers: Record<string, () => Response> = {};
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    return answers[path]!();
  });
  const read = () =>
    readBeamAccount(env, createDb(env.DB), "w1", fetcher as unknown as typeof fetch);

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetcher.mockClear();
    env = {
      ...(await createTestEnv()),
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
    } as unknown as Env;
    Object.assign(answers, {
      "/workspace/current": () => json({ external_id: "ws-1", name: "acme" }),
      "/workspace/ws-1/limits": () => json({ cpu_millicore_limit: 30_000 }),
      "/container/ws-1": () => json([{ status: "RUNNING", reserved_cpu: 16_000 }]),
      "/vm/github-runners/ws-1": () =>
        json({
          installation: { account: "acme", paused: false },
          runners: { running: 2, limit: 100 },
        }),
      "/vm/github-runners/ws-1/jobs": () =>
        json({
          data: [
            {
              run_id: 2,
              label: "beam-4vcpu-ubuntu-2404",
              status: "queued",
              created_at: "2026-12-27T00:00:45Z",
            },
            {
              run_id: 1,
              label: LABEL,
              status: "in_progress",
              created_at: "2026-12-27T00:00:40Z",
            },
          ],
        }),
      "/mcp": () => json({ result: { structuredContent: { credit: { ok: true } } } }),
    });
  });

  const connect = async () => {
    const now = Date.now();
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
    )
      .bind(now)
      .run();
    await createDb(env.DB)
      .insert(schema.providerConnection)
      .values({
        workspaceId: "w1",
        provider: "beam",
        token: await sealToken(env, "w1", "beam", "beam-key-1234"),
        tokenHint: "1234",
        options: {},
      } as never);
  };

  test("asks nothing without a connection", async () => {
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("reads the vCPUs, runners and credit with the connection's key", async () => {
    await connect();
    expect(await read()).toMatchObject({
      vcpus: { used: 20, limit: 30 },
      runners: { running: 2, limit: 100, paused: false },
      outOfCredit: false,
      jobs: [
        { runId: 2, done: false },
        { runId: 1, done: false },
      ],
    });
  });

  test("a part Beam doesn't answer leaves the others", async () => {
    await connect();
    answers["/mcp"] = () => json({}, 500);
    answers["/container/ws-1"] = () => json({ message: "Not allowed" }, 403);
    expect(await read()).toMatchObject({
      vcpus: null,
      outOfCredit: null,
      runners: { running: 2 },
    });
  });

  test("a refused key is marked, and not tried again", async () => {
    await connect();
    answers["/workspace/current"] = () => json({ message: "Unauthorized" }, 401);
    expect(await read()).toBeNull();
    const [row] = await createDb(env.DB)
      .select()
      .from(schema.providerConnection)
      .where(
        and(
          eq(schema.providerConnection.workspaceId, "w1"),
          eq(schema.providerConnection.provider, "beam"),
        ),
      );
    expect(row!.failure).toBe("token_rejected");
    fetcher.mockClear();
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
