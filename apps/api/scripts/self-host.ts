// `pnpm self-host <step>`: sets up and deploys a self-hosted RelayRunner (docs/self-hosting.md).
//
//   provision    Create the D1 database, queues, R2 bucket and Secrets Store secrets, once.
//   github-app   Create the deploy's GitHub App from a manifest (--name to name it), and store
//                its credentials.
//   generate     Write each Worker's wrangler.self-host.jsonc from its wrangler.jsonc.
//   deploy       generate, apply D1 migrations, then deploy the API, webhooks and dashboard.
//   operator     Make a signed-in user (by email) an operator, who sees the dashboard's Admin.
//
// Every step reads self-host.json at the repo root, or the file after --settings, and is safe to
// run again. It signs in to Cloudflare with CLOUDFLARE_API_TOKEN when set, or else with Wrangler's
// own login (`wrangler login`).
import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const appDir = (app: SelfHostApp) => join(repo, "apps", app);
const CONFIG = "wrangler.self-host.jsonc";

const [step, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const at = rest.indexOf(`--${name}`);
  return at >= 0 ? rest[at + 1] : undefined;
};
const settingsPath = resolve(flag("settings") ?? join(repo, "self-host.json"));
// Secrets made before their Worker exists wait here (mode 0600) until `deploy` sets them.
const pendingPath = join(dirname(settingsPath), ".self-host", "pending-secrets.json");

function readSettings(): SelfHostSettings {
  if (!existsSync(settingsPath)) {
    throw new Error(
      `No ${settingsPath}. Copy self-host.example.json there and fill in accountId and hostname.`,
    );
  }
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SelfHostSettings;
  const problems = settingsProblems(settings);
  if (problems.length > 0) throw new Error(`${settingsPath}:\n  ${problems.join("\n  ")}`);
  return settings;
}

function saveSettings(settings: SelfHostSettings) {
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

function wrangler(app: SelfHostApp, args: string[], env: Record<string, string> = {}) {
  console.log(`+ wrangler ${args.join(" ")}  (apps/${app})`);
  execFileSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: appDir(app),
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
}

let cachedToken: string | undefined;
function cloudflareToken(): string {
  cachedToken ??=
    process.env.CLOUDFLARE_API_TOKEN ??
    (
      JSON.parse(
        execFileSync("pnpm", ["exec", "wrangler", "auth", "token", "--json"], {
          cwd: appDir("api"),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
        }),
      ) as { token: string }
    ).token;
  return cachedToken;
}

type CloudflareResponse<T> = { success: boolean; result: T; errors: { message: string }[] };

/** A Cloudflare API call for the account. A 404 answers null. */
async function cloudflare<T>(
  settings: SelfHostSettings,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T | null> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}${path}`,
    {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${cloudflareToken()}`,
        "Content-Type": "application/json",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    },
  );
  if (res.status === 404) return null;
  const json = (await res.json()) as CloudflareResponse<T>;
  if (!res.ok || !json.success) {
    const message = json.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Cloudflare ${init.method ?? "GET"} ${path}: ${message}`);
  }
  return json.result;
}

function baseConfig(app: SelfHostApp) {
  return parseJsonc(readFileSync(join(appDir(app), "wrangler.jsonc"), "utf8")) as Record<
    string,
    unknown
  >;
}

type QueuesConfig = {
  producers?: { queue: string }[];
  consumers?: { queue: string; dead_letter_queue?: string }[];
};

async function provision() {
  const settings = readSettings();
  const api = baseConfig("api");

  // D1: the database named in apps/api/wrangler.jsonc.
  const [db] = api.d1_databases as { database_name: string }[];
  if (!settings.d1DatabaseId) {
    const found = await cloudflare<{ uuid: string; name: string }[]>(
      settings,
      `/d1/database?name=${encodeURIComponent(db!.database_name)}`,
    );
    const existing = found?.find((d) => d.name === db!.database_name);
    const created =
      existing ??
      (await cloudflare<{ uuid: string }>(settings, "/d1/database", {
        method: "POST",
        body: { name: db!.database_name },
      }));
    settings.d1DatabaseId = created!.uuid;
    saveSettings(settings);
    console.log(`D1 ${db!.database_name}: ${settings.d1DatabaseId}`);
  }

  // Queues: every queue the API and webhooks Workers produce to or consume.
  const queues = new Set<string>();
  for (const app of ["api", "webhooks"] as const) {
    const config = baseConfig(app).queues as QueuesConfig;
    for (const q of config.producers ?? []) queues.add(q.queue);
    for (const q of config.consumers ?? []) {
      queues.add(q.queue);
      if (q.dead_letter_queue) queues.add(q.dead_letter_queue);
    }
  }
  const existingQueues = new Set(
    ((await cloudflare<{ queue_name: string }[]>(settings, "/queues?per_page=1000")) ?? []).map(
      (q) => q.queue_name,
    ),
  );
  for (const queue of queues) {
    if (existingQueues.has(queue)) continue;
    await cloudflare(settings, "/queues", { method: "POST", body: { queue_name: queue } });
    console.log(`Queue ${queue}: created`);
  }

  // R2: the webhook dead-letter bucket, whose objects expire after 30 days.
  for (const { bucket_name } of api.r2_buckets as { bucket_name: string }[]) {
    if (!(await cloudflare(settings, `/r2/buckets/${bucket_name}`))) {
      await cloudflare(settings, "/r2/buckets", { method: "POST", body: { name: bucket_name } });
      console.log(`R2 ${bucket_name}: created`);
    }
    await cloudflare(settings, `/r2/buckets/${bucket_name}/lifecycle`, {
      method: "PUT",
      body: {
        rules: [
          {
            id: "expire-30d",
            enabled: true,
            conditions: { prefix: "" },
            deleteObjectsTransition: { condition: { type: "Age", maxAge: 30 * 24 * 60 * 60 } },
          },
        ],
      },
    });
  }

  // Secrets Store: the account has one store; use it, or make it.
  if (!settings.secretsStoreId) {
    const stores = (await cloudflare<{ id: string }[]>(settings, "/secrets_store/stores")) ?? [];
    settings.secretsStoreId =
      stores[0]?.id ??
      (
        await cloudflare<{ id: string }[]>(settings, "/secrets_store/stores", {
          method: "POST",
          body: { name: "default_secrets_store" },
        })
      )?.[0]?.id;
    if (!settings.secretsStoreId) throw new Error("Couldn't find or create a Secrets Store.");
    saveSettings(settings);
    console.log(`Secrets Store: ${settings.secretsStoreId}`);
  }

  // The key provider tokens are sealed with. Made once; a new one would orphan saved tokens.
  await putStoreSecret(settings, "PROVIDER_TOKEN_KEY", randomBytes(32).toString("base64"), {
    keepExisting: true,
  });

  console.log("\nProvisioned. Next: pnpm self-host github-app");
}

async function putStoreSecret(
  settings: SelfHostSettings,
  name: string,
  value: string,
  { keepExisting = false } = {},
) {
  const store = `/secrets_store/stores/${settings.secretsStoreId}/secrets`;
  const fullName = `${settings.secretPrefix ?? ""}${name}`;
  const found = (
    (await cloudflare<{ id: string; name: string }[]>(
      settings,
      `${store}?search=${encodeURIComponent(fullName)}`,
    )) ?? []
  ).find((s) => s.name === fullName);
  if (found && keepExisting) {
    console.log(`Secrets Store ${fullName}: already set`);
    return;
  }
  if (found) {
    await cloudflare(settings, `${store}/${found.id}`, { method: "PATCH", body: { value } });
  } else {
    await cloudflare(settings, store, {
      method: "POST",
      body: [{ name: fullName, value, scopes: ["workers"], comment: "RelayRunner (self-hosted)" }],
    });
  }
  console.log(`Secrets Store ${fullName}: ${found ? "updated" : "set"}`);
}

function addPending(secrets: Record<string, string>) {
  const pending = existsSync(pendingPath)
    ? (JSON.parse(readFileSync(pendingPath, "utf8")) as Record<string, string>)
    : {};
  mkdirSync(dirname(pendingPath), { recursive: true });
  writeFileSync(pendingPath, JSON.stringify({ ...pending, ...secrets }));
  chmodSync(pendingPath, 0o600);
}

async function githubApp() {
  const settings = readSettings();
  if (!settings.secretsStoreId) throw new Error("Run `pnpm self-host provision` first.");
  const port = Number(flag("port") ?? 3978);
  // The host your browser reaches this machine on, such as its Tailscale name. GitHub sends the
  // browser back there with a one-time code once the App exists.
  const browserHost = flag("host") ?? "localhost";
  const listenHost = browserHost === "localhost" ? "127.0.0.1" : "0.0.0.0";
  const base = `http://${browserHost}:${port}`;
  const state = randomBytes(16).toString("hex");
  const owner = settings.github.owner;
  const createUrl = owner
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new?state=${state}`
    : `https://github.com/settings/apps/new?state=${state}`;
  const manifest = JSON.stringify(githubAppManifest(settings, `${base}/callback`, flag("name")));
  const escape = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

  type Exchange = { ok: boolean; html: string; error?: string };
  const exchanges = new Map<string, Promise<Exchange>>();
  async function exchange(url: URL, code: string): Promise<Exchange> {
    try {
      if (url.searchParams.get("state") !== state) throw new Error("The state didn't match.");
      if (!code) throw new Error("GitHub sent no code.");
      const conversion = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
        method: "POST",
        headers: { Accept: "application/vnd.github+json" },
      });
      if (!conversion.ok) {
        throw new Error(`GitHub answered ${conversion.status}: ${await conversion.text()}`);
      }
      const app = (await conversion.json()) as {
        id: number;
        slug: string;
        client_id: string;
        client_secret: string;
        webhook_secret: string;
        pem: string;
      };
      // The API reads the key as PKCS#8 (apps/api/README.md#deploy).
      const pkcs8 = createPrivateKey(app.pem).export({ type: "pkcs8", format: "pem" }).toString();
      await putStoreSecret(settings, "GITHUB_APP_PRIVATE_KEY", pkcs8);
      await putStoreSecret(settings, "GITHUB_WEBHOOK_SECRET", app.webhook_secret);
      addPending({ GITHUB_APP_CLIENT_SECRET: app.client_secret });
      settings.github = {
        ...settings.github,
        appId: String(app.id),
        appSlug: app.slug,
        clientId: app.client_id,
      };
      saveSettings(settings);
      console.log(`\nCreated the GitHub App ${app.slug} (ID ${app.id}).`);
      console.log("Next: pnpm self-host deploy");
      return {
        ok: true,
        html:
          `<p>Created the GitHub App <b>${escape(app.slug)}</b>. You can close this page; ` +
          `the terminal shows what's next.</p>`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: message,
        html:
          `<p>That didn't work: ${escape(message)}</p>` +
          `<p><a href="/">Go back and create the App again</a>. If GitHub made an App before ` +
          `this failed, delete it in its settings first, or pass --name to use another name.</p>`,
      };
    }
  }

  await new Promise<void>((done) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", base);
      const page = (body: string) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><meta name="viewport" content="width=device-width">${body}`);
      };
      if (url.pathname === "/") {
        page(
          `<form method="post" action="${escape(createUrl)}">` +
            `<input type="hidden" name="manifest" value="${escape(manifest)}">` +
            `<p>Creates the GitHub App for ${escape(settings.hostname)}${owner ? ` on ${escape(owner)}` : ""}.</p>` +
            `<button type="submit">Create the GitHub App</button></form>`,
        );
        return;
      }
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      // Browsers can open the callback twice (a preload, a reload). GitHub's code works once, so
      // a repeat waits for the first exchange instead of trying it again.
      const code = url.searchParams.get("code") ?? "";
      if (!exchanges.has(code)) exchanges.set(code, exchange(url, code));
      const result = await exchanges.get(code)!;
      page(result.html);
      if (result.ok) {
        server.close();
        done();
      } else {
        // Keep the page up: go back to it and create the App again.
        exchanges.delete(code);
        console.error(`✘ ${result.error}`);
      }
    });
    server.listen(port, listenHost, () => {
      console.log(`Open ${base}/ and press "Create the GitHub App".`);
    });
  });
}

function generate(settings = readSettings()) {
  for (const app of SELF_HOST_APPS) {
    const config = selfHostConfig(app, baseConfig(app), settings);
    writeFileSync(
      join(appDir(app), CONFIG),
      `// Generated by \`pnpm self-host generate\` from wrangler.jsonc and ${settingsPath}.\n` +
        `// Don't edit it; change self-host.json and generate again.\n${JSON.stringify(config, null, 2)}\n`,
    );
    console.log(`Wrote apps/${app}/${CONFIG}`);
  }
}

/** The Worker secrets the API still needs: generated, or made by an earlier step. */
async function workerSecrets(settings: SelfHostSettings, worker: string) {
  const set = new Set(
    (
      (await cloudflare<{ name: string }[]>(settings, `/workers/scripts/${worker}/secrets`)) ?? []
    ).map((s) => s.name),
  );
  const pending = existsSync(pendingPath)
    ? (JSON.parse(readFileSync(pendingPath, "utf8")) as Record<string, string>)
    : {};
  const missing: Record<string, string> = { ...pending };
  if (!set.has("BETTER_AUTH_SECRET"))
    missing.BETTER_AUTH_SECRET = randomBytes(32).toString("base64");
  if (!set.has("GITHUB_APP_CLIENT_SECRET") && !missing.GITHUB_APP_CLIENT_SECRET) {
    throw new Error(
      "The API has no GITHUB_APP_CLIENT_SECRET. Run `pnpm self-host github-app`, or set it with " +
        "`wrangler secret put GITHUB_APP_CLIENT_SECRET -c wrangler.self-host.jsonc` in apps/api.",
    );
  }
  return missing;
}

async function deploy() {
  const settings = readSettings();
  generate(settings);
  const env = { CLOUDFLARE_ACCOUNT_ID: settings.accountId };
  const api = baseConfig("api");

  wrangler("api", ["d1", "migrations", "apply", "DB", "--remote", "--config", CONFIG], env);

  // The API first: the dashboard's service bindings need it and the webhooks Worker to exist.
  const secrets = await workerSecrets(settings, String(api.name));
  const secretsFile = join(dirname(pendingPath), "deploy-secrets.json");
  const secretArgs: string[] = [];
  if (Object.keys(secrets).length > 0) {
    mkdirSync(dirname(secretsFile), { recursive: true });
    writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    secretArgs.push("--secrets-file", secretsFile);
  }
  try {
    console.log(`+ node scripts/deploy.ts --config ${CONFIG}  (apps/api)`);
    execFileSync("node", ["scripts/deploy.ts", "--config", CONFIG, ...secretArgs], {
      cwd: appDir("api"),
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
  } finally {
    rmSync(secretsFile, { force: true });
  }
  rmSync(pendingPath, { force: true });

  wrangler("webhooks", ["deploy", "--config", CONFIG], env);

  // The dashboard: Vite builds it with the self-hosted config (vite.config.ts reads
  // WRANGLER_CONFIG), then Wrangler deploys the build's own config.
  console.log("+ vite build  (apps/web)");
  execFileSync("pnpm", ["exec", "vite", "build"], {
    cwd: appDir("web"),
    stdio: "inherit",
    env: { ...process.env, ...env, ...webBuildEnv(settings), WRANGLER_CONFIG: CONFIG },
  });
  wrangler("web", ["deploy"], env);

  console.log(`\nDeployed to https://${settings.hostname}`);
  if (!settings.github.appSlug) return;
  console.log(
    `Install the App on your org: https://github.com/apps/${settings.github.appSlug}/installations/new`,
  );
}

function operator() {
  const settings = readSettings();
  const email = rest[0];
  if (!email || email.startsWith("--")) throw new Error("Usage: pnpm self-host operator <email>");
  generate(settings);
  wrangler(
    "api",
    [
      "d1",
      "execute",
      "DB",
      "--remote",
      "--config",
      CONFIG,
      "--command",
      `UPDATE user SET role = 'operator' WHERE email = '${email.replaceAll("'", "''")}'`,
    ],
    { CLOUDFLARE_ACCOUNT_ID: settings.accountId },
  );
}

const steps: Record<string, () => unknown> = {
  provision,
  "github-app": githubApp,
  generate: () => generate(),
  deploy,
  operator,
};

const run = step ? steps[step] : undefined;
if (!run) {
  console.error(`Usage: pnpm self-host <${Object.keys(steps).join("|")}> [--settings <file>]`);
  process.exit(1);
}
try {
  await run();
} catch (error) {
  console.error(`\n✘ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
