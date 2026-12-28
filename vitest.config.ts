import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Vitest's default glob walks the whole repo, including agent worktrees under `.claude/`.
const testFiles = ["apps", "packages", "providers", "tests"].flatMap((dir) =>
  globSync(`${dir}/**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}`, {
    exclude: (path) => path.includes("node_modules"),
  }),
);
const mocksModules = (file: string) => /\bvi\.(do)?[mM]ock\(/.test(readFileSync(file, "utf8"));
const tests = {
  shared: testFiles.filter((file) => !mocksModules(file)),
  isolated: testFiles.filter(mocksModules),
};

export default defineConfig({
  // `.md` imports as text, the way Wrangler bundles them (apps/agents/src/skills.ts).
  plugins: [
    {
      name: "markdown-text",
      transform(code, id) {
        if (id.endsWith(".md"))
          return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  resolve: {
    // Only workerd has `cloudflare:workers`; tests get a stand-in with no-op tracing.
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("tests/cloudflare-workers.ts", import.meta.url)),
      // The dashboard's own imports (apps/web/vite.config.ts).
      "@/": fileURLToPath(new URL("apps/web/src/", import.meta.url)),
    },
  },
  test: {
    // Generous for slow CI runners: an API test that enrolls a machine makes dozens of requests.
    testTimeout: 15_000,
    // Starting a test Postgres (apps/api/src/testing-history.ts) can take over ten seconds when every
    // core is busy.
    hookTimeout: 30_000,
    // The app logs a line per request and webhook, so print them only for tests that fail.
    silent: "passed-only",
    // With TEST_POSTGRES_URL, the API's tests run on Postgres instead of D1 (docs/postgres.md).
    globalSetup: process.env.TEST_POSTGRES_URL ? ["apps/api/src/testing-postgres.ts"] : [],
    setupFiles: ["tests/no-network.ts"],
    projects: [
      // Most files share one module graph per worker, so each doesn't load the app again. That
      // load was about two thirds of the suite's time.
      {
        extends: true,
        test: { name: "shared", include: tests.shared, isolate: false },
      },
      // A file that mocks a module gets its own graph, or the mock would leak into other files.
      {
        extends: true,
        test: { name: "isolated", include: tests.isolated, isolate: true },
      },
    ],
  },
});
