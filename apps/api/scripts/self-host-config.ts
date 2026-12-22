// Builds the Wrangler configs for a self-hosted deploy (docs/self-hosting.md) from each Worker's
// wrangler.jsonc and the deploy's self-host.json. Production's own values never carry over: every
// top-level key, var and secret in wrangler.jsonc is listed below as kept, replaced or dropped,
// and an unlisted one stops the build, so a new production setting can't reach a self-hosted
// deploy unreviewed. self-host-config.test.ts fails when wrangler.jsonc gains one.

/** What a self-hosted deploy is, read from self-host.json at the repo root. */
export type SelfHostSettings = {
  /** The Cloudflare account the Workers deploy to. */
  accountId: string;
  /** The one host everything is served from: the dashboard, the API under /api and webhooks. */
  hostname: string;
  github: {
    /** The org that owns the GitHub App, or empty for a personal account. */
    owner?: string;
    /** Set by `self-host github-app`. */
    appId?: string;
    appSlug?: string;
    clientId?: string;
    /** Whether accounts other than the owner can install the App. */
    public?: boolean;
  };
  /** Set by `self-host provision`. */
  d1DatabaseId?: string;
  /** Set by `self-host provision`. */
  secretsStoreId?: string;
  /** Put before each Secrets Store secret's name, for a store other apps share. */
  secretPrefix?: string;
  /** The Container-backed features to deploy (they need Workers Paid). */
  containers?: ContainerFeature[];
  /** GitHub orgs whose jobs may run on RelayRunner's own Cloudflare Containers. */
  containerRunnerOrgs?: string[];
  /** Turn on Workers AI answers (they're off without it). */
  workersAi?: boolean;
  /** Turn on every feature flag, since a self-hosted deploy has no Flagship app. */
  flagsAllOn?: boolean;
  /** Cloudflare Access in front of /admin. Without it the admin views answer 404. */
  access?: { teamDomain: string; aud: string };
  /** The dashboard's outside links. Each left out (or empty) hides what depends on it. */
  links?: { statusPage?: string; terms?: string; privacy?: string };
};

export const CONTAINER_FEATURES = ["runner", "lint", "blacksmith", "modal"] as const;
export type ContainerFeature = (typeof CONTAINER_FEATURES)[number];

const CONTAINER_CLASSES: Record<string, ContainerFeature> = {
  ContainerRunner: "runner",
  LintRunner: "lint",
  BlacksmithSyncer: "blacksmith",
  ModalLauncher: "modal",
};

export const SELF_HOST_APPS = ["api", "webhooks", "web"] as const;
export type SelfHostApp = (typeof SELF_HOST_APPS)[number];

type Config = Record<string, unknown>;
type Rule = "keep" | "drop" | ((value: unknown, settings: SelfHostSettings) => unknown);

const origin = (settings: SelfHostSettings) => `https://${settings.hostname}`;

// Logs and traces stay in the account's own Workers Logs; production also sends them to
// destinations a self-hosted account doesn't have.
function withoutDestinations(value: unknown): unknown {
  const observability = structuredClone(value) as Record<string, Record<string, unknown>>;
  for (const part of ["logs", "traces"]) delete observability[part]?.destinations;
  return observability;
}

const accountId: Rule = (_, settings) => settings.accountId;
const off: Rule = () => false;

// Top-level keys shared by every Worker.
const COMMON: Record<string, Rule> = {
  $schema: "keep",
  name: "keep",
  main: "keep",
  compatibility_date: "keep",
  compatibility_flags: "keep",
  account_id: accountId,
  // Only the dashboard has a route; the API and webhooks Workers sit behind its service bindings.
  routes: () => [],
  workers_dev: off,
  preview_urls: off,
  observability: withoutDestinations,
  upload_source_maps: "keep",
  // Production's staging environment.
  env: "drop",
};

const API_KEYS: Record<string, Rule> = {
  ...COMMON,
  version_metadata: "keep",
  vars: (vars, settings) => apiVars(vars as Record<string, string>, settings),
  // Email Sending needs a sending domain set up on the account.
  send_email: "drop",
  ratelimits: "keep",
  ai: (value, settings) => (settings.workersAi ? value : undefined),
  // Production's Flagship app; FLAGS_ALL_ON stands in for it.
  flagship: "drop",
  r2_buckets: "keep",
  // The CI archive streams into production's own Pipelines.
  pipelines: "drop",
  triggers: "keep",
  secrets_store_secrets: (value, settings) =>
    storeSecrets(value, settings, ["GITHUB_APP_PRIVATE_KEY", "PROVIDER_TOKEN_KEY"]),
  d1_databases: (value, settings) =>
    (value as Config[]).map((db) => ({
      ...db,
      database_id: required(settings.d1DatabaseId, "d1DatabaseId"),
    })),
  durable_objects: "keep",
  migrations: "keep",
  workflows: "keep",
  containers: (value, settings) => {
    const features = new Set(settings.containers ?? []);
    const kept = (value as Config[]).filter((container) => {
      const feature = CONTAINER_CLASSES[String(container.class_name)];
      if (!feature)
        throw new Error(`self-host-config: no rule for container ${container.class_name}`);
      return features.has(feature);
    });
    return kept.length > 0 ? kept : undefined;
  },
  queues: "keep",
};

// Every var in apps/api/wrangler.jsonc. A function's result replaces it; undefined leaves it out.
const API_VARS: Record<string, Rule> = {
  BETTER_AUTH_URL: (_, s) => origin(s),
  DASHBOARD_URL: (_, s) => origin(s),
  // The audience of agent tokens. The MCP Workers aren't part of a self-hosted deploy.
  AGENTS_MCP_URL: (_, s) => `${origin(s)}/mcp`,
  OPS_MCP_URL: "drop",
  AGENTS_FALLBACK_ORIGIN: "drop",
  EMAIL_FROM: "drop",
  FEEDBACK_EMAIL: "drop",
  // Production's preview hosts, trusted for sign-in.
  PREVIEW_ORIGINS: "drop",
  SESSION_COOKIE_DOMAIN: "drop",
  GITHUB_APP_SLUG: (_, s) => required(s.github.appSlug, "github.appSlug"),
  GITHUB_APP_ID: (_, s) => required(s.github.appId, "github.appId"),
  CLOUDFLARE_ACCOUNT_ID: "drop",
  FLAGSHIP_APP_ID: "drop",
  // The Checks and Spend Apps are production's; empty turns them off, as on staging.
  GITHUB_CHECKS_APP_ID: () => "",
  GITHUB_SPEND_APP_ID: () => "",
  // Partner OAuth apps registered to production's host. Without them, people paste an API key.
  BOAT_OAUTH_CLIENT_ID: "drop",
  GROUNDBOX_OAUTH_CLIENT_ID: "drop",
  ACCESS_TEAM_DOMAIN: (_, s) => s.access?.teamDomain || undefined,
  ACCESS_AUD: (_, s) => s.access?.aud || undefined,
  DEAD_LETTER_ALERT_THRESHOLD: "keep",
  CONTAINER_RUNNER_ORGS: (_, s) => s.containerRunnerOrgs?.join(",") || undefined,
  OPERATOR_PINGS_IGNORE_GITHUB_IDS: "drop",
  AI_GATEWAY_ID: (value, s) => (s.workersAi ? value : undefined),
  // Production's PostHog project.
  POSTHOG_TOKEN: "drop",
};

function apiVars(vars: Record<string, string>, settings: SelfHostSettings) {
  const out = applyRules(vars, API_VARS, settings, "apps/api var") as Record<string, string>;
  out.GITHUB_APP_CLIENT_ID = required(settings.github.clientId, "github.clientId");
  out.STATUS_PAGE_URL = settings.links?.statusPage ?? "";
  if (settings.flagsAllOn) out.FLAGS_ALL_ON = "on";
  return out;
}

const WEBHOOKS_KEYS: Record<string, Rule> = {
  ...COMMON,
  queues: "keep",
  // The Checks and Spend Apps' secrets are production's.
  secrets_store_secrets: (value, settings) =>
    storeSecrets(value, settings, ["GITHUB_WEBHOOK_SECRET"]),
};

const WEB_KEYS: Record<string, Rule> = {
  ...COMMON,
  assets: "keep",
  services: "keep",
  routes: (_, s) => [{ pattern: s.hostname, custom_domain: true }],
  vars: (_, s) =>
    s.access ? { ACCESS_TEAM_DOMAIN: s.access.teamDomain, ACCESS_AUD: s.access.aud } : undefined,
  // Production's preview Workers.
  previews: "drop",
};

const KEYS: Record<SelfHostApp, Record<string, Rule>> = {
  api: API_KEYS,
  webhooks: WEBHOOKS_KEYS,
  web: WEB_KEYS,
};

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`self-host.json has no ${name}. Run the step that sets it first.`);
  return value;
}

function storeSecrets(value: unknown, settings: SelfHostSettings, keep: string[]) {
  const storeId = required(settings.secretsStoreId, "secretsStoreId");
  return (value as Config[])
    .filter((secret) => keep.includes(String(secret.binding)))
    .map((secret) => ({
      ...secret,
      store_id: storeId,
      secret_name: `${settings.secretPrefix ?? ""}${secret.secret_name}`,
    }));
}

function applyRules(
  config: Record<string, unknown>,
  rules: Record<string, Rule>,
  settings: SelfHostSettings,
  what: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    const rule = rules[key];
    if (!rule) {
      throw new Error(
        `self-host-config: no rule for ${what} ${key}. Add one to apps/api/scripts/self-host-config.ts.`,
      );
    }
    const next = rule === "keep" ? value : rule === "drop" ? undefined : rule(value, settings);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

/** The self-hosted Wrangler config for one Worker, from its parsed wrangler.jsonc. */
export function selfHostConfig(app: SelfHostApp, base: Config, settings: SelfHostSettings): Config {
  return applyRules(base, KEYS[app], settings, `apps/${app} key`);
}

/** The build-time variables the dashboard reads its outside links from (apps/web/src/lib/instance.ts). */
export function webBuildEnv(settings: SelfHostSettings): Record<string, string> {
  return {
    VITE_STATUS_PAGE_URL: settings.links?.statusPage ?? "",
    VITE_TERMS_URL: settings.links?.terms ?? "",
    VITE_PRIVACY_URL: settings.links?.privacy ?? "",
    VITE_SPEND_APP_SLUG: "",
  };
}

/** The problems with self-host.json that stop any step, or none. */
export function settingsProblems(settings: Partial<SelfHostSettings>): string[] {
  const problems: string[] = [];
  if (!settings.accountId || !/^[0-9a-f]{32}$/.test(settings.accountId))
    problems.push("accountId must be your Cloudflare account ID (32 hex characters).");
  if (!settings.hostname || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(settings.hostname))
    problems.push("hostname must be a host name on a zone in that account, like ci.example.com.");
  if (!settings.github) problems.push("github must be an object, even if empty.");
  for (const feature of settings.containers ?? []) {
    if (!(CONTAINER_FEATURES as readonly string[]).includes(feature))
      problems.push(`containers can only list ${CONTAINER_FEATURES.join(", ")}, not ${feature}.`);
  }
  if (settings.access && (!settings.access.teamDomain || !settings.access.aud))
    problems.push("access needs both teamDomain and aud, or leave it out.");
  return problems;
}

/**
 * The GitHub App manifest for the deploy (docs/github-app.md lists why each permission is there).
 * Keys are GitHub's permission names, as GET /apps/{slug} lists them.
 */
export function githubAppManifest(settings: SelfHostSettings, redirectUrl: string, name?: string) {
  const base = origin(settings);
  return {
    // GitHub App names are unique across GitHub and at most 34 characters.
    name: (name || `RelayRunner (${settings.hostname})`).slice(0, 34),
    url: base,
    hook_attributes: { url: `${base}/api/webhooks/github`, active: true },
    redirect_url: redirectUrl,
    callback_urls: [`${base}/api/github/setup`, `${base}/api/auth/callback/github`],
    setup_on_update: true,
    request_oauth_on_install: true,
    public: settings.github.public ?? false,
    default_permissions: {
      administration: "write",
      actions: "write",
      checks: "write",
      // Production's App asks for one file (relayrunner.yml); a manifest can't name the file.
      contents: "read",
      pull_requests: "write",
      metadata: "read",
      organization_self_hosted_runners: "write",
      organization_administration: "read",
      // Account permissions: Email addresses and Plan.
      emails: "read",
      plan: "read",
    },
    default_events: ["repository", "workflow_job", "workflow_run", "pull_request"],
  };
}
