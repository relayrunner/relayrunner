import { beforeEach, describe, expect, test } from "vitest";
import { ProviderAuthError } from "../connections/billing/types.ts";
import { beam, type BeamAccount, vcpusUsed } from "./beam.ts";
import { limitsContext, noRoomFor } from "./testing.ts";

const LABEL = "beam-16vcpu-ubuntu-2404";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const account = (changes: Partial<BeamAccount> = {}): BeamAccount => ({
  runners: { account: "acme", paused: false, running: 1, limit: 100 },
  vcpus: { used: 16, limit: 30 },
  outOfCredit: false,
  jobs: [],
  ...changes,
});
const heldFor = (changes: Partial<BeamAccount>) =>
  beam.limitsFor(account(changes), { repo: "acme/app", label: LABEL }).held;
const noRoom = (changes: Partial<BeamAccount>, sent: string[], label: string) =>
  noRoomFor("beam", beam, account(changes), sent, label);

test("holds every job while the account is paused or out of credit", () => {
  const paused = { account: "acme", paused: true, running: 0, limit: 100 };
  expect(heldFor({})).toBeUndefined();
  expect(heldFor({ runners: paused })).toEqual({ reason: "paused" });
  expect(heldFor({ outOfCredit: true })).toEqual({ reason: "no_credit" });
});

describe("the room it has", () => {
  test("a job fits until the vCPUs are used up, counting the jobs just sent", () => {
    expect(noRoom({}, [], "beam-8vcpu-ubuntu-2404")).toBeNull();
    expect(noRoom({}, [], LABEL)).toEqual({
      used: 16,
      needs: 16,
      limit: 30,
      unit: "vcpus",
      plan: true,
    });
    const sent = ["beam-8vcpu-ubuntu-2404", "depot-ubuntu-24.04-16"];
    expect(noRoom({}, sent, "beam-4vcpu-ubuntu-2404")).toBeNull();
    expect(noRoom({}, sent, "beam-8vcpu-ubuntu-2404")).toMatchObject({ used: 24 });
  });

  test("the runner limit counts too", () => {
    const runners = { account: "acme", paused: false, running: 99, limit: 100 };
    const label = "beam-2vcpu-ubuntu-2404";
    expect(noRoom({ runners }, [], label)).toBeNull();
    expect(noRoom({ runners }, [label], label)).toEqual({
      used: 100,
      needs: 1,
      limit: 100,
      unit: "jobs",
      plan: true,
    });
  });

  test("what Beam didn't say limits nothing", () => {
    const silent = { vcpus: null, runners: null, outOfCredit: null };
    expect(heldFor(silent)).toBeUndefined();
    expect(noRoom(silent, [], LABEL)).toBeNull();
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

describe("readAccount", () => {
  const answers: Record<string, () => Response> = {};
  const read = () =>
    beam.readAccount(
      limitsContext(async (input) =>
        answers[new URL(String(input)).pathname.replace("/api/v1", "")]!(),
      ),
    );

  beforeEach(() => {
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

  test("reads the vCPUs, runners and credit", async () => {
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
    answers["/mcp"] = () => json({}, 500);
    answers["/container/ws-1"] = () => json({ message: "Not allowed" }, 403);
    expect(await read()).toMatchObject({
      vcpus: null,
      outOfCredit: null,
      runners: { running: 2 },
    });
  });

  test("a refused key fails the read", async () => {
    answers["/workspace/current"] = () => json({ message: "Unauthorized" }, 401);
    await expect(read()).rejects.toThrow(ProviderAuthError);
  });
});
