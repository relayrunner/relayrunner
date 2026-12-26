// Opens staging (docs/staging.md) in a browser that's already signed in, for coding agents:
//
//   node scripts/staging-browser.mjs /usage [--screenshot usage.png]
//
// It needs CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET. The command line prints each API request
// the page made and where it ended up. To do more on a page, import openStaging in a script:
//
//   const { page, close } = await openStaging();
//   await page.goto("/router");
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const STAGING = "https://staging.relayrunner.dev";

/**
 * A blank page in a browser that's signed in to staging, for an hour. `onRequest` hears of each
 * request staging answered: `{ method, url, status, ms }`.
 */
export async function openStaging({ onRequest, ...contextOptions } = {}) {
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret, HTTPS_PROXY } = process.env;
  if (!id || !secret) throw new Error("Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.");
  const access = { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };

  const browser = await chromium.launch(HTTPS_PROXY ? { proxy: { server: HTTPS_PROXY } } : {});
  try {
    const context = await browser.newContext({ baseURL: STAGING, ...contextOptions });
    // Access wants the token on every request, and only staging may see it. extraHTTPHeaders would
    // send it to every site a page loads from, and route.continue() along any redirect.
    await context.route(
      (url) => url.origin === STAGING,
      async (route) => {
        const request = route.request();
        const headers = { ...(await request.allHeaders()), ...access };
        const start = performance.now();
        const response = await route.fetch({ headers, maxRedirects: 0 });
        const ms = Math.round(performance.now() - start);
        const url = new URL(request.url());
        onRequest?.({ method: request.method(), url, status: response.status(), ms });

        const { location } = response.headers();
        const target = location && new URL(location, url);
        if (request.isNavigationRequest() && target && target.origin === STAGING) {
          // The browser follows a redirect without calling this handler, so the token would be
          // missing. Have the page go there itself.
          const script = `location.replace(${JSON.stringify(target.href).replaceAll("<", "\\u003c")})`;
          return route.fulfill({ contentType: "text/html", body: `<script>${script}</script>` });
        }
        await route.fulfill({ response });
      },
    );
    // Shares its cookies with the context's pages.
    const signIn = await context.request.post("/api/staging/sign-in", {
      headers: access,
      maxRedirects: 0,
    });
    if (!signIn.ok())
      throw new Error(`Staging sign-in answered ${signIn.status()}: ${await signIn.text()}`);
    const close = async () => {
      // Requests still on their way fail once the browser closes, which is fine.
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await browser.close();
    };
    return { context, page: await context.newPage(), close };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { screenshot: { type: "string" } },
  });
  const { page, close } = await openStaging({
    onRequest({ method, url, status, ms }) {
      if (url.pathname.startsWith("/api/"))
        console.log(`${status} ${method} ${url.pathname}${url.search} ${ms} ms`);
    },
  });
  try {
    await page.goto(positionals[0] ?? "/");
    await page.waitForLoadState("networkidle");
    console.log(`Opened ${page.url()} (${await page.title()})`);
    if (values.screenshot) await page.screenshot({ path: values.screenshot, fullPage: true });
  } finally {
    await close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
