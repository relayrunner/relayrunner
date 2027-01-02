import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";

// Keeps the demo's made-up numbers out of search results.
const noindex: Plugin = {
  name: "noindex",
  transformIndexHtml: () => [{ tag: "meta", attrs: { name: "robots", content: "noindex" } }],
};

// Leaves out of the bundle what provider files say only to the people editing them: the schema their
// editor checks against, the page that says a provider bills by the second, and where its runners and
// prices come from.
const trimProviderFiles: Plugin = {
  name: "trim-provider-files",
  enforce: "pre",
  transform: {
    filter: { id: /\/providers\/catalog\/[^/]+\/[^/]+\.json$/ },
    handler(code, id) {
      const { $schema: _, ...file } = JSON.parse(code);
      if (file.billedBySecond) delete file.billedBySecond.source;
      if (/\/(runners|prices)\.json/.test(id))
        for (const each of [file, ...(file.prices ?? [])]) {
          delete each.source;
          delete each.note;
        }
      return { code: JSON.stringify(file), map: null };
    },
  },
};

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // In dev the API Worker (apps/api) runs separately; proxy /api to it so the
  // browser sees one origin, matching production (app.relayrunner.dev/api).
  const apiOrigin = env.API_DEV_ORIGIN ?? "http://localhost:8787";

  // The public demo (docs/demo.md): static files for relayrunner.dev/demo, with no Worker in front.
  const demo = mode === "demo";
  // Whether sample data (src/lib/sample) stands in for the API and sign-in: in the demo, and in a dev
  // server with VITE_AUTH_DISABLED=true. A constant, so any other build drops the sample data.
  const sampleData = demo || (command === "serve" && env.VITE_AUTH_DISABLED === "true");

  // Tells an open tab that a deploy replaced its build (src/lib/build.ts). It's in the page and the
  // Worker but no script, where it would rename every file on every deploy. A build reads this config
  // more than once, so the first read keeps the id for the rest.
  const build = (process.env.DASHBOARD_BUILD ??= randomUUID());

  return {
    ...(demo && {
      base: "/demo/",
      build: { outDir: "dist-demo" },
    }),
    define: {
      "import.meta.env.DEMO": demo,
      "import.meta.env.SAMPLE_DATA": sampleData,
      DASHBOARD_BUILD: JSON.stringify(build),
    },
    // Separate framework dependencies from app code. The shared workspace layout and its
    // imports always load together, while individual pages stay lazy.
    environments: {
      client: {
        build: {
          rolldownOptions: {
            output: {
              codeSplitting: {
                groups: [
                  { name: "framework", tags: ["$initial"], test: /node_modules/ },
                  { name: "dashboard", tags: ["$initial"] },
                  {
                    name: "workspace",
                    test: /\/routes\/_authed\/_workspace\.tsx\?tsr-split=component/,
                  },
                ],
              },
            },
          },
        },
      },
    },
    plugins: [
      trimProviderFiles,
      // Must run before the React plugin.
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
      demo ? noindex : cloudflare(),
      {
        name: "dashboard-build",
        transformIndexHtml: () => [
          { tag: "meta", attrs: { name: "dashboard-build", content: build } },
        ],
      },
      // Start Better Auth's session request while the dashboard downloads.
      !sampleData && {
        name: "preload-session",
        transformIndexHtml: () => [
          {
            tag: "link",
            attrs: {
              rel: "preload",
              as: "fetch",
              href: "/api/auth/get-session",
              crossorigin: "use-credentials",
              fetchpriority: "high",
            },
            injectTo: "head-prepend",
          },
        ],
      },
    ],
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
    server: {
      port: 5179,
      proxy: {
        "/api": { target: apiOrigin, changeOrigin: true },
      },
    },
  };
});
