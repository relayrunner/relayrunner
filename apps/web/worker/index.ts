/**
 * Dashboard Worker. Serves the SPA from static assets and forwards /api/* to
 * the API Worker (apps/api) over a service binding, so the browser only ever
 * sees one origin. That keeps Better Auth cookies first-party on workers.dev
 * and on app.relayrunner.dev, without a route on the API Worker.
 * GitHub webhooks (/api/webhooks/*) go to the webhook ingress Worker
 * (apps/webhooks) instead, which queues them for the API.
 *
 * Operator admin views (/admin/* and /api/admin/*) need a Cloudflare Access JWT
 * (see packages/access). They answer 404 wherever Access isn't configured. The
 * old /dev/* paths redirect to /admin/* (public/_redirects).
 *
 * /ingest/* is PostHog analytics, forwarded so it stays first-party (packages/posthog-proxy).
 *
 * /evaluate/<provider> is the public Evaluate page, served with its share tags written in
 * (evaluate-meta.ts) so link previews show the provider's share image.
 *
 * `run_worker_first` in wrangler.jsonc lists the paths that come here before the assets layer. Any
 * other path comes here only when no file has it (`not_found_handling: "none"`): an earlier build's
 * file, for a tab opened before a deploy (build-files.ts), or a page of the SPA, which gets
 * index.html.
 */
import { gateAdmin, isAdminPath, type AccessEnv } from "@relayrunner/access";
import { isPostHogPath, proxyPostHog } from "@relayrunner/posthog-proxy";
import { buildFile, isBuildFile } from "./build-files";
import { evaluatePage } from "./evaluate-meta";
import { BUILD_HEADER } from "../src/lib/build-header";

interface Env extends AccessEnv {
  API: Fetcher;
  WEBHOOKS: Fetcher;
  ASSETS: Fetcher;
  /** Previews have none: each keeps its own address, so its files are never replaced. */
  BUILD_FILES?: R2Bucket;
}

/** This build's id, which index.html carries too (vite.config.ts). */
declare const DASHBOARD_BUILD: string;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (isBuildFile(pathname)) return buildFile(request, env.BUILD_FILES);
    if (isPostHogPath(pathname)) return proxyPostHog(request);
    if (pathname.startsWith("/api/webhooks/")) {
      return env.WEBHOOKS.fetch(request);
    }
    if (isAdminPath(pathname)) {
      const gate = await gateAdmin(request, env);
      if ("response" in gate) return gate.response;
      // Who Access let in: lets an agent check its service token before it drives an admin view.
      if (pathname === "/admin/access") return Response.json({ identity: gate.identity });
    }
    // OAuth discovery for agent sign-in (apps/api/src/auth/well-known.ts).
    if (
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      pathname.startsWith("/.well-known/")
    ) {
      const response = await env.API.fetch(request);
      // Only browsers send this header. CLIs and machines, with their WebSockets, pass straight through.
      if (!request.headers.has("sec-fetch-mode")) return response;
      const answer = new Response(response.body, response);
      answer.headers.set(BUILD_HEADER, DASHBOARD_BUILD);
      return answer;
    }
    const page = await evaluatePage(request, env.ASSETS);
    if (page) return page;
    const file = await env.ASSETS.fetch(request);
    if (file.status !== 404 || !["GET", "HEAD"].includes(request.method)) return file;
    return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
  },
} satisfies ExportedHandler<Env>;
