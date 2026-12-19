import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { parseJsonc } from "./container-images.ts";
import {
  githubAppManifest,
  SELF_HOST_APPS,
  type SelfHostApp,
  selfHostConfig,
  type SelfHostSettings,
  settingsProblems,
  webBuildEnv,
} from "./self-host-config.ts";

const base = (app: SelfHostApp) =>
  parseJsonc(
    readFileSync(fileURLToPath(new URL(`../../${app}/wrangler.jsonc`, import.meta.url)), "utf8"),
  ) as Record<string, unknown>;

const settings: SelfHostSettings = {
  accountId: "0123456789abcdef0123456789abcdef",
  hostname: "ci.example.com",
  github: { owner: "example-org", appId: "42", appSlug: "example-relay", clientId: "Iv1.abc" },
  d1DatabaseId: "11111111-2222-3333-4444-555555555555",
  secretsStoreId: "fedcba9876543210fedcba9876543210",
};

// Values that belong to RelayRunner's own deploy and must never reach a self-hosted one.
const PRODUCTION = [
  "b233b6d6fd9eae9e093651bfb043c119", // account
  "eac3493b9fef4234a832f5f3fdcc8a41", // Secrets Store
  "relayrunner.dev",
  "relayrunner.app",
  "relayrun.workers.dev",
  "relayrunner.cloudflareaccess.com",
  "phc_", // PostHog
  "grafana",
];

describe("selfHostConfig", () => {
  // Fails when a wrangler.jsonc gains a key, var, secret or container without a rule. Add the rule
  // to self-host-config.ts: keep it, replace it with the deploy's own value, or drop it.
  test.each(SELF_HOST_APPS)("has a rule for everything in apps/%s/wrangler.jsonc", (app) => {
    expect(() => selfHostConfig(app, base(app), settings)).not.toThrow();
  });

  test.each(SELF_HOST_APPS)("keeps production's values out of apps/%s", (app) => {
    const text = JSON.stringify(selfHostConfig(app, base(app), settings));
    for (const value of PRODUCTION) expect(text).not.toContain(value);
  });

  test("points the API at the deploy's host, App, database and store", () => {
    const api = selfHostConfig("api", base("api"), settings);
    expect(api.account_id).toBe(settings.accountId);
    expect(api.routes).toEqual([]);
    expect(api.workers_dev).toBe(false);
    expect(api.vars).toMatchObject({
      BETTER_AUTH_URL: "https://ci.example.com",
      DASHBOARD_URL: "https://ci.example.com",
      AGENTS_MCP_URL: "https://ci.example.com/mcp",
      GITHUB_APP_SLUG: "example-relay",
      GITHUB_APP_ID: "42",
      GITHUB_APP_CLIENT_ID: "Iv1.abc",
      GITHUB_CHECKS_APP_ID: "",
      GITHUB_SPEND_APP_ID: "",
      STATUS_PAGE_URL: "",
    });
    expect(api.d1_databases).toEqual([
      expect.objectContaining({ binding: "DB", database_id: settings.d1DatabaseId }),
    ]);
    expect(api.secrets_store_secrets).toEqual([
      expect.objectContaining({
        binding: "GITHUB_APP_PRIVATE_KEY",
        store_id: settings.secretsStoreId,
      }),
      expect.objectContaining({ binding: "PROVIDER_TOKEN_KEY", store_id: settings.secretsStoreId }),
    ]);
  });

  test("leaves out the features a self-hosted deploy doesn't have", () => {
    const api = selfHostConfig("api", base("api"), settings);
    for (const key of ["send_email", "flagship", "pipelines", "ai", "containers", "env"])
      expect(api).not.toHaveProperty(key);
    for (const name of ["POSTHOG_TOKEN", "PREVIEW_ORIGINS", "ACCESS_AUD", "FLAGS_ALL_ON"])
      expect(api.vars).not.toHaveProperty(name);
  });

  test("turns on the optional features it's asked for", () => {
    const api = selfHostConfig("api", base("api"), {
      ...settings,
      containers: ["blacksmith"],
      containerRunnerOrgs: ["example-org"],
      workersAi: true,
      flagsAllOn: true,
      secretPrefix: "RELAYRUNNER_",
      access: { teamDomain: "example.cloudflareaccess.com", aud: "aud123" },
      links: { statusPage: "https://status.example.com" },
    });
    expect((api.containers as { class_name: string }[]).map((c) => c.class_name)).toEqual([
      "BlacksmithSyncer",
    ]);
    expect(api.ai).toEqual({ binding: "AI" });
    expect(api.vars).toMatchObject({
      CONTAINER_RUNNER_ORGS: "example-org",
      FLAGS_ALL_ON: "on",
      ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
      ACCESS_AUD: "aud123",
      STATUS_PAGE_URL: "https://status.example.com",
    });
    expect(api.secrets_store_secrets).toEqual([
      expect.objectContaining({ secret_name: "RELAYRUNNER_GITHUB_APP_PRIVATE_KEY" }),
      expect.objectContaining({ secret_name: "RELAYRUNNER_PROVIDER_TOKEN_KEY" }),
    ]);
  });

  test("serves the dashboard on the deploy's host, behind the same service bindings", () => {
    const web = selfHostConfig("web", base("web"), settings);
    expect(web.routes).toEqual([{ pattern: "ci.example.com", custom_domain: true }]);
    expect(web.services).toEqual(base("web").services);
    expect(web).not.toHaveProperty("previews");
    expect(web).not.toHaveProperty("vars");
  });

  test("keeps only the main App's webhook secret", () => {
    const webhooks = selfHostConfig("webhooks", base("webhooks"), settings);
    expect(webhooks.routes).toEqual([]);
    expect(webhooks.secrets_store_secrets).toEqual([
      expect.objectContaining({
        binding: "GITHUB_WEBHOOK_SECRET",
        store_id: settings.secretsStoreId,
      }),
    ]);
  });

  test("names the step that's missing a value", () => {
    expect(() => selfHostConfig("api", base("api"), { ...settings, d1DatabaseId: "" })).toThrow(
      /d1DatabaseId/,
    );
  });
});

describe("webBuildEnv", () => {
  test("hides RelayRunner's own links unless the deploy names its own", () => {
    expect(webBuildEnv(settings)).toEqual({
      VITE_STATUS_PAGE_URL: "",
      VITE_TERMS_URL: "",
      VITE_PRIVACY_URL: "",
      VITE_SPEND_APP_SLUG: "",
    });
    expect(
      webBuildEnv({ ...settings, links: { terms: "https://example.com/terms" } }),
    ).toMatchObject({ VITE_TERMS_URL: "https://example.com/terms" });
  });
});

describe("settingsProblems", () => {
  test("accepts complete settings", () => {
    expect(settingsProblems(settings)).toEqual([]);
  });

  test("names each problem", () => {
    expect(
      settingsProblems({
        accountId: "nope",
        hostname: "localhost",
        containers: ["gpu" as never],
        access: { teamDomain: "x", aud: "" },
      }),
    ).toHaveLength(5);
  });
});

describe("githubAppManifest", () => {
  test("points the App's webhook and sign-in at the deploy's host", () => {
    const manifest = githubAppManifest(settings, "http://localhost:3978/callback");
    expect(manifest.hook_attributes.url).toBe("https://ci.example.com/api/webhooks/github");
    expect(manifest.callback_urls).toEqual([
      "https://ci.example.com/api/github/setup",
      "https://ci.example.com/api/auth/callback/github",
    ]);
    expect(manifest.request_oauth_on_install).toBe(true);
    expect(manifest.default_events).toContain("workflow_job");
    expect(manifest.name.length).toBeLessThanOrEqual(34);
  });
});
