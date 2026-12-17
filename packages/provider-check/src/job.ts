// The real-job rules: a JIT runner minted on a repo the caller admins, started through the
// provider, running one short workflow job. Uses the `gh` CLI for GitHub.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, isObject } from "./client.ts";
import { ONLINE_BUDGET_MS, TERMINAL } from "./contract.ts";
import type { ApiFacts, Row } from "./prices.ts";
import { fail } from "./report.ts";
import { type Context, type Gh, startBody } from "./context.ts";
import { checkUsage, type RateLine } from "./usage.ts";

const run = promisify(execFile);
export const ghCli: Gh = async (args) => {
  const { stdout } = await run("gh", ["api", ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim() ? JSON.parse(stdout) : null;
};

export const WORKFLOW_FILE = "rr-provider-check.yml";

/** The workflow the real-job rules dispatch. `provider-check init` prints it. */
export const WORKFLOW = `# Dispatched by \`npx @relayrunner/provider-check --repo <this repo>\` to run one job on a
# runner started through your Provider API. Commit it to the default branch.
name: RelayRunner provider check
on:
  workflow_dispatch:
    inputs:
      label:
        description: The runner label the check minted
        required: true
jobs:
  check:
    runs-on: \${{ inputs.label }}
    timeout-minutes: 10
    steps:
      - run: echo "Running on $RUNNER_NAME ($(uname -sm), $(nproc) cpus)"
      - run: sleep 20
`;

const notFound = (error: unknown) =>
  /HTTP 404|Not Found/i.test(
    error instanceof Error
      ? `${error.message} ${(error as { stderr?: string }).stderr ?? ""}`
      : String(error),
  );

export async function runJob(ctx: Context, repo: string, row: Row | null, facts: ApiFacts | null) {
  const gh = ctx.options.gh ?? ghCli;
  const { client } = ctx;
  let branch = "main";
  const ready = await ctx.rule(
    "JB0",
    `Repo ${repo} is ready for a real job`,
    "start-a-runner",
    async () => {
      if (!row) fail("no routed price row to start at");
      try {
        branch = String(
          ((await gh([`repos/${repo}`])) as { default_branch?: string })?.default_branch ?? "main",
        );
      } catch (error) {
        fail(
          `gh can't read ${repo}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
        );
      }
      try {
        await gh([`repos/${repo}/actions/workflows/${WORKFLOW_FILE}`]);
      } catch {
        fail(
          `.github/workflows/${WORKFLOW_FILE} isn't on ${branch}; run \`provider-check init\` and commit what it prints`,
        );
      }
    },
  );
  if (!ready) return;

  const label = `provider-check-${Math.random().toString(36).slice(2, 10)}`;
  let runnerId: number | null = null;
  let leaseId: string | null = null;
  let accepted: Record<string, unknown> | null = null;
  let dispatchedAt = 0;
  try {
    const online = await ctx.rule(
      "JB1",
      "Real runner: 202, then online in GitHub within 3 min",
      "start-a-runner",
      async () => {
        const jit = (await gh([
          "-X",
          "POST",
          `repos/${repo}/actions/runners/generate-jitconfig`,
          "-f",
          `name=${label}`,
          "-F",
          "runner_group_id=1",
          "-f",
          `labels[]=${label}`,
        ])) as { runner: { id: number }; encoded_jit_config: string };
        runnerId = jit.runner.id;
        const body = startBody(ctx, row, facts, {
          jit: jit.encoded_jit_config,
          runnerName: label,
          repository: repo,
        });
        leaseId = body.lease_id;
        const answer = await client.call("POST", "/runners", {
          body,
          idempotencyKey: body.lease_id,
        });
        if (answer.status >= 200 && answer.status < 300) ctx.leases.push(body.lease_id);
        if (answer.status !== 202) fail(`start: expected 202, ${describe(answer)}`);
        accepted = answer.body as Record<string, unknown>;
        const acceptedAt = ctx.now();
        dispatchedAt = ctx.now();
        await gh([
          "-X",
          "POST",
          `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
          "-f",
          `ref=${branch}`,
          "-f",
          `inputs[label]=${label}`,
        ]);
        ctx.log(`Waiting for runner ${label} to come online…`);
        for (;;) {
          try {
            const runner = (await gh([`repos/${repo}/actions/runners/${runnerId}`])) as {
              status?: string;
            };
            if (runner?.status === "online") return;
          } catch (error) {
            // Gone: it already took its one job and left.
            if (notFound(error)) return;
            throw error;
          }
          if (ctx.now() - acceptedAt > ONLINE_BUDGET_MS)
            fail(`not online ${ONLINE_BUDGET_MS / 1000} s after the 202`);
          await ctx.sleep(5_000);
        }
      },
    );
    if (!online || !leaseId || !accepted) return;

    let completedAt: number | null = null;
    await ctx.rule(
      "JB2",
      "Job runs and the lease ends completed",
      "get-a-runners-status",
      async () => {
        ctx.log("Waiting for the job to finish…");
        const deadline = ctx.now() + 12 * 60_000;
        let status = "";
        let body: Record<string, unknown> = {};
        while (!TERMINAL.includes(status)) {
          if (ctx.now() > deadline)
            fail(`lease still ${status} 12 min after the job was dispatched`);
          await ctx.sleep(10_000);
          const answer = await client.call("GET", `/runners/${leaseId}`);
          body = isObject(answer.body) ? answer.body : {};
          status = String(body.status ?? "");
        }
        // The job's completed_at is the end the bound is measured from.
        const runs = (await gh([
          `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=10`,
        ])) as {
          workflow_runs: { id: number; created_at: string }[];
        };
        for (const r of runs.workflow_runs.filter(
          (r) => Date.parse(r.created_at) >= dispatchedAt - 60_000,
        )) {
          const jobs = (await gh([`repos/${repo}/actions/runs/${r.id}/jobs`])) as {
            jobs: {
              runner_name: string | null;
              completed_at: string | null;
              conclusion: string | null;
            }[];
          };
          const job = jobs.jobs.find((j) => j.runner_name === label);
          if (job) {
            if (job.conclusion !== "success")
              fail(`the job ran on ${label} but concluded ${job.conclusion}`);
            completedAt = job.completed_at ? Date.parse(job.completed_at) : null;
          }
        }
        if (completedAt === null) fail(`no job ran on ${label}`);
        if (status !== "ended" || body.end_reason !== "completed")
          fail(`lease is ${status}/${String(body.end_reason)}, expected ended/completed`);
      },
    );

    const first = accepted as Record<string, unknown>;
    await checkUsage(ctx, {
      prefix: "JU",
      leaseId,
      rates: first.rates as RateLine[],
      acceptedAt: Date.parse(String(first.accepted_at)),
      endRef: completedAt ?? ctx.now(),
      row,
      facts,
      maxRuntimeSeconds: Math.min(facts?.maxRuntimeSeconds ?? 900, 900),
    });
  } finally {
    // Leave nothing behind, whatever failed.
    if (leaseId) {
      const status = await client.call("GET", `/runners/${leaseId}`).catch(() => null);
      if (status && !TERMINAL.includes(String((status.body as { status?: string })?.status)))
        await client.call("DELETE", `/runners/${leaseId}?reason=job_cancelled`).catch(() => null);
    }
    if (runnerId !== null)
      await gh(["-X", "DELETE", `repos/${repo}/actions/runners/${runnerId}`]).catch(() => null);
  }
}
