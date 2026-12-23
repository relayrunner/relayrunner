// Opens every page of the public demo's build (docs/demo.md) in a browser, and fails on what a
// visitor shouldn't see: an error, a call for the API or another site, a page without the demo's
// notice, or a link to a GitHub account other than the made-up one. Run after
// `pnpm --filter @relayrunner/web build:demo`.
//
// The pages come from the dashboard's route tree, so a new page is checked without being listed
// here, along with each page's tabs. A new route with a parameter needs a value in PARAMS.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright";

const root = join(import.meta.dirname, "..");
const dist = join(root, "apps", "web", "dist-demo");
const TABS_AT_ONCE = 4;

/** A sample value for each parameter in a route's path. */
const PARAMS = { $provider: "blacksmith", $workspaceId: "sample" };

/** Panels that open over a page, which no route names. */
const PANELS = [
  "/runners?runner=machine:sample",
  "/history?run=1-4-1",
  `/performance?wf=${encodeURIComponent("acme/app:CI")}`,
];

/** Other sites a page may load from: GitHub's own pictures of coding agents. */
const LOADS = [/^https:\/\/avatars\.githubusercontent\.com\/in\/\d+/];

/** GitHub accounts a page may link to: the sample one and ours. */
const GITHUB_OWNERS = ["acme", "relayrunner", "organizations", "settings", "apps", "marketplace"];

const TYPES = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Serves the build as its Worker does: a path that isn't a file gets the app. */
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://demo").pathname));
  if (!path.startsWith("/demo/")) return res.writeHead(404).end();
  const isFile = statSync(join(dist, path), { throwIfNoEntry: false })?.isFile();
  const file = join(dist, isFile ? path : "/demo/index.html");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const routeTree = readFileSync(join(root, "apps", "web", "src", "routeTree.gen.ts"), "utf8");
const routes = [
  ...routeTree.match(/export interface FileRoutesByTo \{([^}]*)\}/)[1].matchAll(/^\s*'([^']+)':/gm),
].map(([, route]) =>
  route.replace(/\$\w+/g, (param) => {
    if (!PARAMS[param]) throw new Error(`${route}: add a sample value for ${param} to PARAMS.`);
    return PARAMS[param];
  }),
);

const queue = [...routes, ...PANELS];
const seen = new Set(queue.map(pageKey));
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
  await page.goto(`${origin}/demo${address}`, { waitUntil: "networkidle" });
  // A page that sent us to one already on the list is checked there.
  const landed = pageKey(page.url().slice(`${origin}/demo`.length));
  if (landed !== pageKey(address)) {
    if (seen.has(landed) && !found.size) return page.close();
    seen.add(landed);
  }
  // Lets a page's skeleton give way, and sections below it load.
  await page.waitForTimeout(400);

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
  for (const problem of found) problems.push(`${address} ${problem}`);
  await page.close();
}

const started = Date.now();
let checked = 0;
const browser = await chromium.launch();
try {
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
  await browser.close();
  server.close();
}

const seconds = ((Date.now() - started) / 1000).toFixed(0);
console.log(`Opened ${checked} demo pages in ${seconds}s.`);
if (problems.length) {
  console.error(problems.toSorted().join("\n"));
  process.exit(1);
}
