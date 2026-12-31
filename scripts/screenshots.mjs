// Captures dashboard screenshots for the README and the site from the dev build's sample data.
//
//   pnpm screenshots            all shots, light and dark
//   pnpm screenshots router     just the named shots
//
// The shots, their pages and sizes are in apps/site/src/lib/screenshots.json. The script starts
// the dashboard with VITE_AUTH_DISABLED=true (no API, sample data). README shots go to
// .github/readme/ as PNG; site shots go to apps/site/public/screenshots/ as WebP, full size and
// 1440 wide. SITE_SHOTS below are README-only shots of one element on the site's own pages, taken
// from the site's dev server.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import sharp from "sharp";
import SHOTS from "../apps/site/src/lib/screenshots.json" with { type: "json" };

const PORT = 5199;
const BASE = `http://localhost:${PORT}`;
const SITE_PORT = 5198;
const SITE_BASE = `http://localhost:${SITE_PORT}`;
const README_DIR = ".github/readme";
const SITE_DIR = "apps/site/public/screenshots";

/** Hides the closest `selector` around the given text, so a marketing shot isn't a wall of warnings. */
const hideAround = (page, text, selector) =>
  page
    .getByText(text)
    .first()
    .evaluate((el, sel) => el.closest(sel)?.style.setProperty("display", "none"), selector);

/** Steps after loading the page, for shots that open or trim something. */
const STEPS = {
  // One Needs attention row (the offline machine) tells the story; a second for the same machine is noise.
  runners: (page) => hideAround(page, "studio-mini needs a runner update", "div"),
  // The setup nudge is for new workspaces, and failures aren't the runner order's story.
  router: async (page) => {
    await page.getByText("first choice").first().waitFor();
    await page
      .locator('section[aria-label="Set up a repo"]')
      .evaluateAll((els) => els.forEach((el) => el.style.setProperty("display", "none")));
    await page
      .locator('section[aria-label^="Couldn\'t route"]')
      .evaluateAll((els) => els.forEach((el) => el.style.setProperty("display", "none")));
  },
  history: async (page) => {
    await page.getByText("fix(api): retry a payment that timed out").first().click();
    await page.getByRole("dialog").getByText("test", { exact: true }).first().click();
  },
};

/** README shots of one element on a site page, on a transparent background. */
const SITE_SHOTS = {
  // The Mac app's menu and Jobs window, as drawn on /download with made-up jobs (MacAppPreview.astro).
  mac: { path: "/download", selector: ".dl-preview .mac-stage", width: 1280 },
};

const only = process.argv.slice(2);
const pick = (shots) => Object.keys(shots).filter((name) => !only.length || only.includes(name));
const names = pick(SHOTS);
const siteNames = pick(SITE_SHOTS);

async function waitForServer(base) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(base)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`Nothing started on ${base}`);
}

const start = (filter, args, env = {}) =>
  spawn("pnpm", ["--filter", filter, "dev", ...args], {
    env: { ...process.env, ...env },
    stdio: "ignore",
    detached: true,
  });

function prepare() {
  // Operator pages show in dev builds but not to anyone using the dashboard.
  for (const label of ["Providers", "Admin"])
    document.querySelector(`nav[aria-label="${label}"]`)?.style.setProperty("display", "none");
  // The dashboard's own footer links are noise in a screenshot.
  document.querySelector("footer")?.style.setProperty("display", "none");
}

const servers = [
  names.length &&
    start("@relayrunner/web", ["--port", String(PORT), "--strictPort"], {
      VITE_AUTH_DISABLED: "true",
    }),
  // Without --ignore-lock, Astro moves to the background under a coding agent, or defers to a dev
  // server that's already running.
  siteNames.length && start("@relayrunner/site", ["--port", String(SITE_PORT), "--ignore-lock"]),
].filter(Boolean);

try {
  await Promise.all([
    names.length && waitForServer(BASE),
    siteNames.length && waitForServer(SITE_BASE),
  ]);
  await mkdir(SITE_DIR, { recursive: true });
  const browser = await chromium.launch();
  for (const scheme of ["light", "dark"]) {
    const newPage = async (viewport, deviceScaleFactor) => {
      const page = await browser.newPage({
        baseURL: BASE,
        viewport,
        deviceScaleFactor,
        colorScheme: scheme,
      });
      // The dashboard's theme key (apps/web/src/lib/theme.ts).
      await page.addInitScript((theme) => localStorage.setItem("rr-theme", theme), scheme);
      return page;
    };
    const capture = async (name) => {
      const shot = SHOTS[name];
      // A shot with a `width` fits a wider window into the same 2880 pixels as the rest.
      const width = shot.width ?? 1440;
      const height = Math.round((shot.height * width) / 1440);
      const page = await newPage({ width, height }, 2880 / width);
      await page.goto(shot.path);
      await STEPS[name]?.(page);
      await page.waitForLoadState("networkidle");
      // Lets charts and sheet transitions settle.
      await sleep(1500);
      await page.evaluate(prepare);
      const image = sharp(await page.screenshot());
      const file = `${name}-${scheme}`;
      await Promise.all([
        shot.readme !== false &&
          image.clone().png({ palette: true, colors: 256 }).toFile(`${README_DIR}/${file}.png`),
        shot.site !== false &&
          image.clone().webp({ quality: 82 }).toFile(`${SITE_DIR}/${file}.webp`),
        shot.site !== false &&
          image.clone().resize(1440).webp({ quality: 82 }).toFile(`${SITE_DIR}/${file}-1440.webp`),
      ]);
      await page.close();
      console.log(file);
    };
    // Three at a time, so the dev server and the browser keep up.
    const queue = [...names];
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        for (let name = queue.shift(); name; name = queue.shift()) await capture(name);
      }),
    );
    for (const name of siteNames) {
      const shot = SITE_SHOTS[name];
      const page = await newPage({ width: shot.width, height: 900 }, 2);
      await page.goto(SITE_BASE + shot.path);
      await page.waitForLoadState("networkidle");
      // Leaves the element's rounded corners see-through on GitHub's light and dark pages.
      await page.evaluate(() => {
        for (const el of [document.documentElement, document.body]) el.style.background = "none";
      });
      const image = sharp(await page.locator(shot.selector).screenshot({ omitBackground: true }));
      const file = `${name}-${scheme}`;
      await image.png({ palette: true, colors: 256 }).toFile(`${README_DIR}/${file}.png`);
      await page.close();
      console.log(file);
    }
  }
  await browser.close();
} finally {
  for (const server of servers) process.kill(-server.pid);
}
