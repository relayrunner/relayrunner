#!/usr/bin/env node
// provider-check: checks a Provider API v1 implementation, one rule at a time.
//
//   PROVIDER_API_KEY=… npx @relayrunner/provider-check --base https://api.example.dev/v1
//   npx @relayrunner/provider-check init > .github/workflows/rr-provider-check.yml
import { parseArgs } from "node:util";
import { WORKFLOW, WORKFLOW_FILE } from "./job.ts";
import { failed, formatReport } from "./report.ts";
import { run } from "./run.ts";

const HELP = `Checks a RelayRunner Provider API v1 implementation against the contract.

Usage:
  provider-check --base <url> [options]   Run the checks. The key comes from PROVIDER_API_KEY.
  provider-check init                     Print the workflow the real-job check dispatches
                                          (commit it as .github/workflows/${WORKFLOW_FILE}).

Options:
  --base <url>          Your Provider API base URL, such as https://api.example.dev/v1.
  --prices <url>        Your price file. Default: <origin of base>/.well-known/runner-prices.json
  --price <key>         The price whose machine the check asks for, by its key, such as linux-x64-4cpu-16gib.
                        Default: the cheapest routed standard machine.
  --repo <owner/name>   Run one real job: mints a JIT runner there with \`gh\` (needs admin).
  --no-start            Only the rules that start nothing.
  --usage-wait <s>      How long to wait for final usage. Default: your price file's window + 120 s.
  --json                Print the report as JSON.

Use a test key on your own account: the run starts one runner (two with --repo), each billed
at most your minimum for that machine.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string" },
    prices: { type: "string" },
    price: { type: "string" },
    repo: { type: "string" },
    "no-start": { type: "boolean" },
    "usage-wait": { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (positionals[0] === "init") {
  process.stdout.write(WORKFLOW);
  process.exit(0);
}
if (values.help || !values.base) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
const key = process.env.PROVIDER_API_KEY;
if (!key) {
  console.error("Set PROVIDER_API_KEY to a test key for your Provider API.");
  process.exit(2);
}

const report = await run({
  base: values.base,
  key,
  pricesUrl: values.prices,
  price: values.price,
  repo: values.repo,
  noStart: values["no-start"],
  usageWaitSeconds: values["usage-wait"] ? Number(values["usage-wait"]) : undefined,
  log: values.json ? undefined : (line) => console.error(line),
});
console.log(
  values.json ? JSON.stringify(report, null, 2) : formatReport(report, process.stdout.isTTY),
);
process.exit(failed(report) ? 1 : 0);
