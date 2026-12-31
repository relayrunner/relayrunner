// Opens every page of the public demo's build (docs/demo.md) in a browser, and fails on what a
// visitor shouldn't see: an error, a call for the API or another site, a page without the demo's
// notice, or a link to a GitHub account other than the made-up one. Run after
// `pnpm --filter @relayrunner/web build:demo`.
//
// The pages come from the dashboard's route tree, so a new page is checked without being listed
// here, along with each page's tabs. A new route with a parameter needs a value in PARAMS.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const root = join(import.meta.dirname, "..");
const TABS_AT_ONCE = 4;

const shard = Number(process.env.DEMO_SHARD ?? 1);
const count = Number(process.env.DEMO_SHARDS ?? 1);
if (!Number.isInteger(shard) || !Number.isInteger(count) || shard < 1 || shard > count)
  throw new Error(`Invalid demo shard ${shard}/${count}`);

/** A sample value for each parameter in a route's path. */
const PARAMS = { $provider: "blacksmith", $workspaceId: "sample" };

/** Panels that open over a page, which no route names. */
const PANELS = [
  "/providers/blacksmith?view=connection",
  "/runners?runner=machine:sample",
  "/history?run=1-4-1",
  `/performance?wf=${encodeURIComponent("acme/app:CI")}`,
];

/** Other sites a page may load from: GitHub's own pictures of coding agents. */
const LOADS = [/^https:\/\/avatars\.githubusercontent\.com\/in\/\d+/];

/** GitHub accounts a page may link to: the sample one and ours. */
const GITHUB_OWNERS = ["acme", "relayrunner", "organizations", "settings", "apps", "marketplace"];

const routeTree = readFileSync(join(root, "apps", "web", "src", "routeTree.gen.ts"), "utf8");
const routes = [
  ...routeTree.match(/export interface FileRoutesByTo \{([^}]*)\}/)[1].matchAll(/^\s*'([^']+)':/gm),
].map(([, route]) =>
  route.replace(/\$\w+/g, (param) => {
    if (!PARAMS[param]) throw new Error(`${route}: add a sample value for ${param} to PARAMS.`);
    return PARAMS[param];
  }),
);

/** The demo's own Worker config serves the build, so the check covers that too. */
const web = join(root, "apps", "web");
const worker = spawn(
  join(web, "node_modules", ".bin", "wrangler"),
  ["dev", "--config", "wrangler.demo.jsonc", "--ip", "127.0.0.1", "--port", "0"],
  { cwd: web, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
);
/** Wrangler runs its server as a child of its own, so stop the whole group. */
const stopWorker = () => worker.exitCode ?? process.kill(-worker.pid);
const origin = await new Promise((resolve, reject) => {
  let output = "";
  const read = (chunk) => {
    output += chunk;
    const ready = output.match(/Ready on (http:\/\/[\d.]+:\d+)/);
    if (ready) resolve(ready[1]);
  };
  worker.stdout.on("data", read);
  worker.stderr.on("data", read);
  worker.on("error", reject);
  worker.on("exit", () => reject(new Error(`wrangler dev stopped:\n${output}`)));
});

// Each CI job opens a slice of the route tree and follows the tabs it discovers.
// Mark all the starting pages seen so sidebar links don't repeat the other jobs' work.
const pages = [...routes, ...PANELS];
const seen = new Set(pages.map(pageKey));
const queue = pages.filter((_, index) => index % count === shard - 1);
const problems = [];

/** What makes a page worth opening on its own: its path, without the provider, and its tab. */
function pageKey(address) {
  const url = new URL(address, origin);
  const path = url.pathname.replace(/^(\/providers?\/)[^/]+/, "$1*");
  return `${path}?${url.searchParams.get("view") ?? ""}&${["runner", "wf", "run"].filter((panel) => url.searchParams.has(panel))}`;
}

async function check(context, address) {
  const page = await context.newPage();
  const found = new Set();
  await page.route(
    (url) => url.origin !== origin || !url.pathname.startsWith("/demo/"),
    (route) => {
      const url = route.request().url();
      if (LOADS.some((allowed) => allowed.test(url)))
        return route.fulfill({ contentType: "image/svg+xml", body: "<svg/>" });
      found.add(`asked for ${url.replace(origin, "")}`);
      return route.fulfill({ status: 404 });
    },
  );
  page.on("pageerror", (error) => found.add(`threw: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") found.add(`logged: ${message.text().split("\n")[0]}`);
  });
  await page.goto(`${origin}/demo${address}`);
  // The demo serves data locally. Wait for the workspace and its lazy pages and panels
  // to render instead of spending nearly a second idle on every page.
  await page.locator("main").waitFor();
  if (PANELS.includes(address)) await page.getByRole("dialog").waitFor();
  await page
    .locator('[aria-busy="true"][aria-label^="Loading"]')
    .first()
    .waitFor({ state: "hidden" });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  // A page that sent us to one already on the list is checked there.
  const landed = pageKey(page.url().slice(`${origin}/demo`.length));
  if (landed !== pageKey(address)) {
    if (seen.has(landed) && !found.size) return page.close();
    seen.add(landed);
  }

  const text = await page.locator("body").innerText();
  for (const phrase of [
    "Something went wrong",
    "Couldn't show this part",
    "That page doesn't exist",
  ])
    if (text.includes(phrase)) found.add(`shows "${phrase}"`);
  if (!text.includes("demo workspace with made-up data")) found.add("has no demo notice");

  const links = await page.locator("a[href]").evaluateAll((all) => all.map((a) => a.href));
  for (const link of new Set(links)) {
    const url = new URL(link);
    const [, first] = url.pathname.split("/");
    if (url.hostname === "github.com" && first && !GITHUB_OWNERS.includes(first))
      found.add(`links to github.com/${first}`);
    if (url.origin !== origin) continue;
    if (!url.pathname.startsWith("/demo/")) {
      found.add(`links outside the demo: ${url.pathname}`);
      continue;
    }
    const next = url.pathname.slice("/demo".length) + url.search;
    if (seen.has(pageKey(next))) continue;
    seen.add(pageKey(next));
    queue.push(next);
  }
  // Tables and commands can scroll within their panels. The page itself should fit a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  // A chart can keep its old width until its resize observer has fired and React has painted.
  const overflow = await page.evaluate(async () => {
    await document.fonts.ready;
    const root = document.documentElement;
    const until = performance.now() + 1000;
    do {
      await new Promise(requestAnimationFrame);
      if (root.scrollWidth <= root.clientWidth) return 0;
    } while (performance.now() < until);
    return root.scrollWidth - root.clientWidth;
  });
  if (overflow > 0) found.add(`overflows a phone by ${overflow}px`);
  // The order clips its contents, so an offscreen button wouldn't widen the page.
  if (new URL(page.url()).pathname === "/demo/router") {
    const fits = await page.getByRole("list", { name: "Runner order" }).evaluate((order) => {
      const bounds = order.getBoundingClientRect();
      return [...order.querySelectorAll("button")].every((button) => {
        const { left, right } = button.getBoundingClientRect();
        return left >= bounds.left && right <= bounds.right;
      });
    });
    if (!fits) found.add("clips runner controls on a phone");
  }
  for (const problem of found) problems.push(`${address} ${problem}`);
  await page.close();
}

const started = Date.now();
let checked = 0;
let browser;
try {
  // The address the site links to.
  const entry = await fetch(`${origin}/demo`);
  if (!entry.ok || new URL(entry.url).pathname !== "/demo/")
    problems.push(`/demo answers ${entry.status} at ${entry.url}`);
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Each page can add more to the queue, so start the next one whenever a tab is free.
  const open = new Set();
  while (queue.length || open.size) {
    while (queue.length && open.size < TABS_AT_ONCE) {
      const tab = check(context, queue.shift()).finally(() => open.delete(tab));
      open.add(tab);
      checked += 1;
    }
    await Promise.race(open);
  }
} finally {
  await browser?.close();
  stopWorker();
}

const seconds = ((Date.now() - started) / 1000).toFixed(0);
console.log(`Opened ${checked} demo pages in ${seconds}s.`);
if (problems.length) {
  console.error(problems.toSorted().join("\n"));
  process.exit(1);
}
