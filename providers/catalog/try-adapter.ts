// Runs one lease through a provider's adapter.ts against the provider's real API, without the
// Router: mint a one-job runner on a repository you admin, start it, follow it, read its usage and
// cancel it (or release it, after a job, for an adapter whose machine outlives its runner). Use it to
// try an adapter before RelayRunner routes jobs to it.
//
//   PROVIDER_KEY=gbx_... pnpm --filter @relayrunner/provider-catalog try groundbox \
//     --repo relayrunner/relayrunner-staging-ci-tests [--os linux] [--arch x64] [--cpus 2] [--wait 600]
//     [--watch-after 90]
//
// The runner registers with the label `relayrunner-try`. It cancels the lease once the runner is
// running, unless --wait gives a job that many seconds to pick it up (push a workflow with
// `runs-on: relayrunner-try` to the repository). Spec providers also need PROVIDER_BASE_URL.
// Needs `gh` signed in as someone who admins the repository.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { AdapterContext, Lease, ProviderAdapter } from "@relayrunner/provider-adapter";
import { ADAPTERS, type AdapterId } from "./adapters.ts";

const LABEL = "relayrunner-try";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    os: { type: "string", default: "linux" },
    arch: { type: "string", default: "x64" },
    cpus: { type: "string", default: "2" },
    wait: { type: "string", default: "0" },
    // Seconds to watch the machine after its job ended before releasing it, to see whether it stops
    // (and stops billing) by itself.
    "watch-after": { type: "string", default: "0" },
  },
});

const id = positionals[0] as AdapterId | undefined;
const key = process.env.PROVIDER_KEY;
if (!id || !(id in ADAPTERS) || !values.repo || !key) {
  console.error(
    `Usage: PROVIDER_KEY=... try-adapter <${Object.keys(ADAPTERS).join("|")}> --repo owner/name`,
  );
  process.exit(2);
}

const adapter = ADAPTERS[id] as ProviderAdapter<unknown>;
const customer = `cus-try-${randomBytes(6).toString("hex")}`;
const account = { key, customer, baseUrl: process.env.PROVIDER_BASE_URL?.replace(/\/+$/, "") };
const ctx: AdapterContext = { fetch: (input, init) => fetch(input, init), now: Date.now };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);

const gh = (args: string[]) =>
  JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }) || "null");

// A lowercase ULID, as the contract's lease ids are.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const leaseId = () => {
  let time = "";
  for (let ms = Date.now(), i = 0; i < 10; i++, ms = Math.floor(ms / 32))
    time = ALPHABET[ms % 32] + time;
  return `lse-${time}${[...randomBytes(16)].map((b) => ALPHABET[b % 32]).join("")}`;
};

const lease: Lease = {
  leaseId: leaseId(),
  customer,
  shape: { os: values.os, arch: values.arch, cpus: Number(values.cpus), memoryGib: 0 },
  github: { repository: values.repo, jitConfig: "" },
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  maxRuntimeSeconds: 3600,
};

log(`minting a one-job runner on ${values.repo} (label ${LABEL})`);
const jit = gh([
  "-X",
  "POST",
  `repos/${values.repo}/actions/runners/generate-jitconfig`,
  "-f",
  `name=${lease.leaseId}`,
  "-F",
  "runner_group_id=1",
  "-f",
  `labels[]=${LABEL}`,
]) as { runner: { id: number }; encoded_jit_config: string };
lease.github.jitConfig = jit.encoded_jit_config;

try {
  log(`starting ${lease.leaseId} on ${id}`);
  const started = await adapter.start(ctx, account, lease);
  log(`start: ${JSON.stringify(started)}`);
  if (!started.ok) process.exitCode = 1;
  else {
    // As RelayRunner does, the provider's ref for the machine goes back on every later call.
    const ref = started.providerRef ?? undefined;
    const waitUntil = Date.now() + Number(values.wait) * 1000;
    let last = "";
    for (const until = Date.now() + 10 * 60_000; Date.now() < until;) {
      const status = await adapter
        .status(ctx, account, lease.leaseId, ref)
        .catch((e) => `error: ${e}`);
      if (status !== last) log(`status: ${(last = status)}`);
      if (["ended", "cancelled", "failed"].includes(status)) break;
      if (status === "running" && Date.now() >= waitUntil) break;
      await sleep(5000);
    }
    if (!["ended", "cancelled", "failed"].includes(last)) {
      log(`cancel: ${await adapter.cancel(ctx, account, lease.leaseId, "not_needed", ref)}`);
      await sleep(5000);
      log(`status: ${await adapter.status(ctx, account, lease.leaseId, ref).catch((e) => e)}`);
    } else if (adapter.release) {
      const watchUntil = Date.now() + Number(values["watch-after"]) * 1000;
      while (Date.now() < watchUntil) {
        // Without a release, does the machine stop by itself, and does its usage stop growing?
        const [status, usage] = await Promise.all([
          adapter.status(ctx, account, lease.leaseId, ref).catch((e) => `error: ${e}`),
          adapter.usage(ctx, account, lease.leaseId, ref).catch(() => null),
        ]);
        log(`watch: status ${status}, usage ${JSON.stringify(usage)}`);
        await sleep(5000);
      }
      // The runner exited but its machine outlives it, as RelayRunner's release after a job.
      log(`release: ${await adapter.release(ctx, account, lease.leaseId, ref)}`);
      await sleep(5000);
    }
    log(`usage: ${JSON.stringify(await adapter.usage(ctx, account, lease.leaseId, ref))}`);
  }
} finally {
  // A runner that never took a job stays registered; a one-job runner that did is gone already.
  try {
    gh(["-X", "DELETE", `repos/${values.repo}/actions/runners/${jit.runner.id}`]);
  } catch {
    // Already removed.
  }
}
