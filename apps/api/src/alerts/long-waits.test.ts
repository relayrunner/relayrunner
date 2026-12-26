import type { RunnerKey } from "@relayrunner/runner-order";
import { eq, sql } from "drizzle-orm";
import { beforeEach, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { LineEntry } from "../durable-objects/router.ts";
import type { MachineStatus } from "../durable-objects/machine-session.ts";
import type { Env } from "../env.ts";
import { clearJobMachine, setJobMachine } from "../ingest/jobs.ts";
import { takeHealthAlerts } from "../operator/health-issues.ts";
import * as testing from "../testing.ts";

// What GitHub says about each job: queued, unless a test says otherwise.
const github = vi.hoisted(() => ({ workflowJobState: vi.fn() }));
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobState: github.workflowJobState,
}));
const { sweepLongWaits, waitingJobsQuery } = await import("./long-waits.ts");
const { alertWorkspaces } = await import("./workspace-alerts.ts");

const QUEUED = {
  status: "queued",
  conclusion: null,
  runnerName: null,
  startedAt: null,
  completedAt: null,
};
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = new Date(Date.UTC(2030, 0, 2, 12, 30));
const ago = (minutes: number) => new Date(now.getTime() - minutes * MIN);

let env: Env;
let db: Db;
let line: { machineIds: string[]; jobs: LineEntry[] };
/** Each connected machine as its link says it is. Full and long connected, unless a test says so. */
let links: Record<string, Partial<MachineStatus>>;
let workspace: { id: string; installationId: number };
let userId: string;
const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
  messageId: "m",
}));

beforeEach(async () => {
  line = { machineIds: [], jobs: [] };
  links = {};
  github.workflowJobState.mockReset().mockResolvedValue(QUEUED);
  env = {
    ...(await testing.createTestEnv()),
    EMAIL: { send } as unknown as SendEmail,
    ROUTER: { getByName: () => ({ line: async () => line }) },
    MACHINE_LINK: {
      getByName: (id: string) => ({
        status: async () => ({
          online: true,
          connectedAt: ago(300).getTime(),
          slots: 1,
          running: 1,
          ...links[id],
        }),
      }),
    },
  } as unknown as Env;
  db = createDb(env.DB);
  const { cookie, user } = await testing.signIn(env);
  userId = user.id;
  workspace = (await testing.createWorkspace(env, cookie, "Acme", "acme")).workspace;
  send.mockClear(); // The welcome email.
});

let ids = 9_000_000;
type JobOptions = {
  step?: RunnerKey;
  label?: string;
  repo?: string;
  routed?: boolean;
  status?: string;
  /** When GitHub made the job, when an approval held it back until `waited`. */
  created?: number;
  machineId?: string;
  completed?: number;
};
/** A job queued `waited` minutes ago, in a run of its own. */
async function job(
  waited: number,
  { label = "rr-0123456789ab", repo = "acme/api", routed = true, ...options }: JobOptions = {},
) {
  const id = (ids += 1);
  const { step = "machine", status = "queued", created = waited, machineId, completed } = options;
  const run = { repositoryId: 1, runId: id, runAttempt: 1 };
  const shared = {
    ...run,
    id,
    installationId: workspace.installationId,
    repositoryFullName: repo,
    name: "test",
    labels: [label],
    machineId,
    completedAt: completed === undefined ? null : ago(completed),
    createdAt: ago(created),
    updatedAt: ago(waited),
  };
  await db.insert(schema.workflowJob).values({
    ...shared,
    kind: "job",
    headSha: "abc",
    status,
    githubCreatedAt: ago(created),
  });
  await db.insert(schema.jobTiming).values({ ...shared, queuedAt: ago(created) });
  if (routed)
    await db.insert(schema.routeDecision).values({
      ...run,
      workspaceId: workspace.id,
      step,
      runner: label,
      skipped: [],
      notInOrder: [],
      machine: [],
      github: [],
    });
  return id;
}

const jobs = async (count: number, waited: number, options?: JobOptions) => {
  for (let i = 0; i < count; i++) await job(waited, options);
};

const machine = (id: string, set: Partial<typeof schema.machine.$inferInsert> = {}) =>
  db.insert(schema.machine).values({
    id,
    userId,
    name: id,
    os: "macos",
    arch: "arm64",
    deviceKind: "laptop",
    cliVersion: "0.40.0",
    ...set,
  });

/** One 15-minute check and the emails it sends. */
async function sweep(at = now) {
  send.mockClear();
  await sweepLongWaits(env, db, at);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, at), at);
  return send.mock.calls.map(([message]) => message);
}

test("emails once 3 jobs have waited half an hour on a busy laptop, and says why nothing else took them", async () => {
  await machine("build-mac");
  // It's running a job.
  await job(10, { status: "in_progress", machineId: "build-mac" });
  await jobs(2, 40);
  await job(29);
  expect(await sweep()).toEqual([]);

  await job(110, { repo: "acme/web" });
  line = {
    machineIds: ["build-mac"],
    jobs: [
      {
        repo: "acme/api",
        passed: [
          { key: "blacksmith", reason: "minutes_limit" },
          { key: "groundbox", reason: "provider_held", held: { reason: "out_of_credit" } },
          { key: "github", reason: "turned_off" },
        ] as LineEntry["passed"],
      },
      // An older job's reason for the same step is out of date.
      { repo: "acme/api", passed: [{ key: "blacksmith", reason: "provider_unhealthy" }] },
      { repo: "acme/api" },
    ],
  };
  const [email, ...rest] = await sweep();
  expect(rest).toEqual([]);
  expect(email!.subject).toBe("build-mac is busy, so 3 jobs have waited up to 110 minutes (Acme)");
  expect(email!.text).toContain(
    "build-mac is full. The other steps in your runner order couldn't take these jobs. Blacksmith was over its minutes limit. Groundbox was out of free minutes and credit. GitHub-hosted was turned off in the runner order. Fix one of those",
  );
  expect(email!.text).toContain("The jobs are mostly in acme/api and acme/web.");
  expect(email!.text).toContain("/api/unsubscribe/");

  // Told once, then reminded two days later while it lasts.
  expect(await sweep(new Date(now.getTime() + 15 * MIN))).toEqual([]);
});

test("one job waiting over 2 hours is enough", async () => {
  await job(119);
  expect(await sweep()).toEqual([]);
  await job(125);
  expect((await sweep()).map((email) => email.subject)).toEqual([
    "2 jobs have waited up to 2 hours for a self-hosted runner (Acme)",
  ]);
});

test("a full machine that ran nothing lately may be stuck, and an old CLI needs an update", async () => {
  await machine("old-mac", { cliVersion: "0.38.1" });
  await machine("busy-linux");
  await job(5, { status: "completed", machineId: "busy-linux", completed: 3 });
  await jobs(4, 45);
  line = { machineIds: ["old-mac", "busy-linux"], jobs: [{ repo: "acme/api", passed: [] }] };
  const [email] = await sweep();
  expect(email!.subject).toBe(
    "old-mac may be stuck, so 4 jobs have waited up to 45 minutes (Acme)",
  );
  expect(email!.text).toContain(
    'Update relayrunner there to the latest version, then restart "relayrunner connect" to clear the stuck jobs.',
  );
  expect(email!.text).toContain("runner=machine%3Aold-mac");
});

test("a machine that just reconnected, or was added from GitHub, isn't called stuck", async () => {
  await machine("new-mac");
  links["new-mac"] = { connectedAt: ago(5).getTime() };
  await machine("gh-runner", {
    source: "github",
    userId: null,
    workspaceId: workspace.id,
    routingLabel: "rr-runner-0123abcd",
  });
  await jobs(2, 45);
  await job(45, { label: "rr-runner-0123abcd" });
  line = { machineIds: ["new-mac"], jobs: [{ repo: "acme/api", passed: [] }] };
  const [email] = await sweep();
  expect(email!.subject).toMatch(/^gh-runner and new-mac are busy, so 3 jobs/);
  expect(email!.text).toContain(
    "No job has run on new-mac in the last 30 minutes, though it reconnected a short time ago.",
  );
  expect(email!.text).toContain("Nothing else in your runner order could take these jobs.");
});

test("leaves out a machine that went offline or has room, though a job was sent to it", async () => {
  for (const id of ["gone-mac", "free-mac", "build-linux"]) await machine(id);
  links["gone-mac"] = { online: false, connectedAt: null, running: 0 };
  links["free-mac"] = { running: 0 };
  await job(45, { machineId: "gone-mac" });
  await job(45, { machineId: "free-mac" });
  await job(45);
  await job(5, { status: "in_progress", machineId: "build-linux" });
  line.machineIds = ["build-linux"];
  const [email] = await sweep();
  expect(email!.subject).toMatch(/^build-linux is busy, so 3 jobs/);
});

test("says when the relay sets no label for the other steps, after the steps it does", async () => {
  await jobs(3, 45);
  const passed = [
    { key: "github", reason: "not_configured" },
    { key: "blacksmith", reason: "minutes_limit" },
  ] as LineEntry["passed"];
  line.jobs = [{ repo: "acme/api", passed }];
  const [email] = await sweep();
  expect(email!.text).toContain(
    "Blacksmith was over its minutes limit. The relay doesn't set a label for GitHub-hosted.",
  );
});

test("a wait keeps counting when a machine is given the job and gives it back", async () => {
  await machine("build-mac");
  const id = await job(125);
  await setJobMachine(db, id, "build-mac");
  await clearJobMachine(db, id, "build-mac");
  expect((await sweep())[0]!.subject).toMatch(/1 job has waited 2 hours/);
});

test("names a provider we start runners on, or a larger GitHub runner with its own name", async () => {
  await jobs(3, 50, { label: "relayrunner-modal-4cpu-0123456789ab", step: "modal" });
  const [modal] = await sweep();
  expect(modal!.subject).toBe("3 jobs have waited up to 50 minutes for Modal (Acme)");
  expect(modal!.text).not.toContain("Skip when jobs wait");

  await db.delete(schema.healthIssue);
  await jobs(4, 50, { label: "our-big-runner", step: "github" });
  const [github] = await sweep();
  expect(github!.subject).toMatch(/^4 jobs .* for GitHub-hosted runners/);
});

test("names the provider most of the jobs wait on, and counts the others", async () => {
  await jobs(3, 50, { label: "ubuntu-latest", step: "github" });
  await job(35);
  const [email] = await sweep();
  expect(email!.subject).toBe(
    "3 jobs have waited up to 50 minutes for GitHub-hosted runners (Acme)",
  );
  expect(email!.text).toContain("GitHub hasn't started them yet.");
  expect(email!.text).toContain("Skip when jobs wait");
  expect(email!.text).toContain("Another job is waiting for other runners.");
});

test("leaves out jobs we didn't route, that are held back, or that just got their approval", async () => {
  await jobs(3, 60, { routed: false });
  await jobs(3, 60, { status: "waiting" });
  await jobs(3, 5, { created: 300 });
  expect(await sweep()).toEqual([]);
  expect(github.workflowJobState).not.toHaveBeenCalled();

  // Approved more than a day after GitHub made it, then left waiting.
  await job(150, { created: 30 * 60 });
  expect(await sweep()).toHaveLength(1);
});

test("asks GitHub first, so a lost webhook doesn't look like a wait", async () => {
  // The oldest started long ago, and the next is gone from GitHub.
  const started: number[] = [];
  for (let i = 0; i < 6; i++) started.push(await job(110));
  const gone = await job(100);
  await jobs(2, 40);
  github.workflowJobState.mockImplementation(async (_token, _repo, id) => {
    if (id === gone) return null;
    return { ...QUEUED, status: started.includes(id) ? "in_progress" : "queued" };
  });
  expect(await sweep()).toEqual([]);
  // GitHub's answer is kept, so it isn't asked about that job again.
  const [row] = await db
    .select()
    .from(schema.workflowJob)
    .where(eq(schema.workflowJob.id, started[0]!));
  expect(row!.status).toBe("in_progress");

  // The email counts only the jobs still waiting.
  await job(35);
  expect((await sweep())[0]!.subject).toMatch(/^3 jobs have waited up to 40 minutes/);

  // While GitHub can't be asked, the open issue stays as it was.
  github.workflowJobState.mockRejectedValue(new Error("502"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await sweep();
  const [issue] = await db.select().from(schema.healthIssue);
  expect(issue).toMatchObject({ kind: "long-waits", clearedAt: null, alerts: 1 });
});

test("jobs that clear and pile up again within the week keep the reminder schedule", async () => {
  await jobs(3, 40);
  expect(await sweep()).toHaveLength(1);
  await db.update(schema.workflowJob).set({ status: "in_progress" });
  expect(await sweep(new Date(now.getTime() + 15 * MIN))).toEqual([]);
  await jobs(3, -DAY / MIN + 40);
  expect(await sweep(new Date(now.getTime() + DAY))).toEqual([]);
});

test("a person can turn it off for one workspace", async () => {
  await jobs(3, 40);
  await db.insert(schema.notificationWorkspaceSetting).values({
    userId,
    workspaceId: workspace.id,
    type: "long-wait",
    enabled: false,
  });
  expect(await sweep()).toEqual([]);
});

test.skipIf(testing.onPostgres)(
  "reads only unfinished jobs, even when statistics say every table is small",
  async () => {
    await db.run("analyze");
    await env.DB.prepare("update sqlite_stat1 set stat = '1 1 1 1 1'").run();
    const plan = await db.all<{ detail: string }>(
      sql`explain query plan ${waitingJobsQuery(now.getTime())}`,
    );
    const details = plan.map((row) => row.detail);
    // The workspaces are few, and the only table it may read whole. `label` is a job's own labels.
    expect(details.filter((detail) => /^SCAN (?!workspace$|label )/.test(detail))).toEqual([]);
    expect(details[0]).toContain("job_timing_unfinished_idx");
  },
);
