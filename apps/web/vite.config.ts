import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";

// Keeps the demo's made-up numbers out of search results.
const noindex: Plugin = {
  name: "noindex",
  transformIndexHtml: () => [{ tag: "meta", attrs: { name: "robots", content: "noindex" } }],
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

  return {
    ...(demo && {
      base: "/demo/",
      // Served from the folder above, so the files' paths match their addresses.
      build: { outDir: "dist-demo/demo", emptyOutDir: true },
    }),
    define: { "import.meta.env.DEMO": demo, "import.meta.env.SAMPLE_DATA": sampleData },
    plugins: [
      // Must run before the React plugin.
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
      demo ? noindex : cloudflare(),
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
