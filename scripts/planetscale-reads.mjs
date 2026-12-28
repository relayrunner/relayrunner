// Compare the same PlanetScale branch over two complete windows. See docs/postgres.md.
import { parseArgs } from "node:util";

const metrics = [
  "planetscale_primary_pods_cpu_util_percentages",
  "planetscale_primary_pods_iops_total",
  "queries",
  "blocks_hit",
  "blocks_read",
  "rows_returned_per_query",
  "latency_p95",
  "query_errors",
];

const hour = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

async function read(url, start, end, authorization, request) {
  const target = new URL(url);
  target.search = new URLSearchParams({
    metrics: metrics.join(","),
    from: iso(start),
    to: iso(end),
    steps: "96",
  });
  const response = await request(target, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(`PlanetScale returned HTTP ${response.status} for ${iso(start)}.`);
  const { interval, series } = await response.json().catch(() => {
    throw new Error("PlanetScale returned invalid JSON.");
  });
  if (!(Number.isFinite(interval) && interval > 0 && Array.isArray(series)))
    throw new Error("PlanetScale returned invalid metric data.");

  const values = new Map();
  for (const { metric, labels, points } of series) {
    const dimensions = Object.keys(labels ?? {})
      .sort()
      .map((key) => `${key}=${labels[key]}`);
    const name = [metric, ...dimensions].join(" ");
    const samples = new Map();
    for (const [at, value] of points) {
      if (at * 1000 >= start && at * 1000 < end && Number.isFinite(value)) samples.set(at, value);
    }
    if (samples.size) {
      if (values.has(name)) throw new Error(`Duplicate time series for ${name}.`);
      values.set(name, {
        mean: [...samples.values()].reduce((sum, x) => sum + x, 0) / samples.size,
        count: samples.size,
      });
    }
  }
  if (!values.size) throw new Error(`No samples for ${iso(start)} through ${iso(end)}.`);
  return { from: iso(start), to: iso(end), interval, values };
}

export async function compare(args, env = process.env, request = fetch) {
  const {
    values: { org, database, branch, before, after, hours },
  } = parseArgs({
    args,
    options: {
      org: { type: "string" },
      database: { type: "string" },
      branch: { type: "string", default: "main" },
      before: { type: "string" },
      after: { type: "string" },
      hours: { type: "string", default: "24" },
    },
  });
  const start = Date.parse(before);
  const next = Date.parse(after);
  const span = Number(hours) * hour;
  if (
    !org ||
    !database ||
    !branch ||
    ![before, after].every((s) => s?.endsWith("Z") && Number.isFinite(Date.parse(s))) ||
    !Number.isInteger(Number(hours)) ||
    span < hour ||
    span > 7 * 24 * hour
  )
    throw new Error(
      "Usage: node scripts/planetscale-reads.mjs --org ORG --database DB --before UTC_START --after UTC_START [--branch main] [--hours 24]. Use UTC timestamps ending in Z and 1 to 168 hours.",
    );
  if (start + span > next || next + span > Date.now())
    throw new Error(
      "Choose two complete windows, with the earlier one ending before the later one starts.",
    );
  const { PLANETSCALE_SERVICE_TOKEN_ID: id, PLANETSCALE_SERVICE_TOKEN: token } = env;
  if (!id || !token || /[^\x21-\x7e]/.test(id + token))
    throw new Error(
      "Set PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN with read_branch access.",
    );
  const url = `https://api.planetscale.com/v1/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/branches/${encodeURIComponent(branch)}/metrics`;
  const [a, b] = await Promise.all(
    [start, next].map((from) => read(url, from, from + span, `${id}:${token}`, request)),
  );
  if (a.interval !== b.interval)
    throw new Error("The sampling intervals differ. Choose aligned windows.");
  const expected = Math.max(1, Math.floor(span / (a.interval * 1000)));
  const names = new Set([...a.values.keys(), ...b.values.keys()]);
  for (const metric of metrics)
    if (![...names].some((name) => name.split(" ")[0] === metric)) names.add(metric);
  const rows = [...names].map((metric) => {
    const left = a.values.get(metric);
    const right = b.values.get(metric);
    const comparable = left && right && left.count === right.count && left.count >= expected;
    const change =
      comparable && left.mean !== 0 ? `${((right.mean / left.mean - 1) * 100).toFixed(1)}%` : "—";
    return {
      metric,
      before: left?.mean ?? null,
      after: right?.mean ?? null,
      change,
      samples: `${left?.count ?? 0}/${right?.count ?? 0}`,
    };
  });
  return {
    org,
    database,
    branch,
    before: a.from,
    beforeEnd: a.to,
    after: b.from,
    afterEnd: b.to,
    interval: a.interval,
    rows,
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const result = await compare(args.filter((arg) => arg !== "--json"));
    if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
    else {
      const { rows, ...periods } = result;
      console.log(periods);
      console.table(rows);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
