// Better Auth's tables in the shape its Drizzle adapter expects: the core four (user, session,
// account, verification), then the organization plugin's, renamed to workspaces (see auth.ts).
// Gateway tables (installations and their repos, then machines and routes) follow. After changing anything
// here, run `pnpm db:generate` to write a new migration.
import { JOB_LOG_CHOICES, type MachineSharing, type MoveReason } from "@relayrunner/activity";
import { EVALUATION_STATES, type OutcomeCounts } from "@relayrunner/api-types";
import type { JobUsage } from "@relayrunner/machine-protocol";
import type {
  HostedProviderId,
  NamespaceShape,
  PriceFileApi,
  PriceFileSource,
} from "@relayrunner/providers";
import type {
  ProviderRegion,
  ProviderStatus,
  ProviderTrust,
  Soc2Status,
  ZeroDataRetention,
} from "@relayrunner/providers/catalog";
import type { RetryRunner } from "@relayrunner/runner-order";
import type { InstallPing } from "../operator/install-ping-queue.ts";
import type { StepTime } from "../reports/step-phases.ts";
import { CHAT_KINDS, type ChatAlert } from "@relayrunner/email/catalog";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  index,
  integer,
  foreignKey,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const timestamps = {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
};

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  // Global role, separate from per-workspace member roles. "operator" sees the dashboard's Admin
  // section. Null for everyone else. Granted by SQL for now (docs/cloudflare-access.md).
  role: text("role"),
  // When their workspace memberships were last read from GitHub (src/github/memberships.ts), so the
  // dashboard's workspace list only asks GitHub every few minutes.
  installationsSyncedAt: integer("installations_synced_at", { mode: "timestamp_ms" }),
  // The Terms of Service and Privacy Policy versions they last agreed to, and when
  // (@relayrunner/activity LEGAL_VERSIONS, routes/me.ts). Null until they first agree.
  termsVersion: text("terms_version"),
  privacyVersion: text("privacy_version"),
  legalAgreedAt: integer("legal_agreed_at", { mode: "timestamp_ms" }),
  // The IANA time zone the dashboard shows their times and days in (routes/me.ts). Null follows
  // the browser's zone.
  timeZone: text("time_zone"),
  // When they turned off product analytics (Settings › Profile, routes/me.ts). Null shares usage
  // analytics: the dashboard loads PostHog and the API's product events (operator/product-events.ts)
  // carry their id. Set, the dashboard sends nothing and the API sends nothing under their id.
  analyticsOffAt: integer("analytics_off_at", { mode: "timestamp_ms" }),
  ...timestamps,
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // The workspace the dashboard is looking at. Set by the organization plugin.
    activeWorkspaceId: text("active_workspace_id"),
    ...timestamps,
  },
  (table) => [index("session_user_id_idx").on(table.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (table) => [
    index("account_user_id_idx").on(table.userId),
    // Sign-in finds the account by its GitHub id.
    index("account_provider_account_idx").on(table.providerId, table.accountId),
  ],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ...timestamps,
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

// A workspace is Better Auth's organization, and one GitHub App installation (#315): installing the
// App on an account or org makes its workspace. Uninstalling leaves it inactive, and installing again
// brings it back (src/github/installation-ids.ts). Name, slug and logo follow the account's login and
// avatar (src/github/installations.ts ensureWorkspace). Users can't create one.
export const workspace = sqliteTable(
  "workspace",
  {
    id: text("id").primaryKey(),
    installationId: integer("installation_id")
      .notNull()
      .unique()
      .references((): AnySQLiteColumn => githubInstallation.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    logo: text("logo"),
    metadata: text("metadata"),
    // JSON RunnerOrder (@relayrunner/runner-order). Null means the default order.
    runnerOrder: text("runner_order"),
    // JSON RetrySettings (@relayrunner/runner-order): automatic retries of jobs whose runner failed
    // (src/routing/retries.ts). Null means off.
    retrySettings: text("retry_settings"),
    // Whether the Router skips a hosted runner type that stopped picking up jobs
    // (src/routing/provider-health.ts). On unless someone turns it off on the Router page.
    skipUnhealthyRunners: integer("skip_unhealthy_runners", { mode: "boolean" })
      .notNull()
      .default(true),
    // The size, in vCPUs, of a job whose relay hands its runner to the Router (`auto`) and that has
    // no size of its own (auto_job.size). Null means DEFAULT_AUTO_SIZE.
    autoSize: integer("auto_size"),
    // When an owner or admin turned off AI features (src/ai/settings.ts) in Settings › General, and
    // who. Null means on, the default.
    aiOffAt: integer("ai_off_at", { mode: "timestamp_ms" }),
    aiOffBy: text("ai_off_by").references((): AnySQLiteColumn => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  // The AI settings read (src/ai/settings.ts) loads the workspaces that turned AI off each minute.
  (table) => [index("workspace_ai_off_idx").on(table.aiOffAt)],
);

// Who can see a workspace, synced from the installations their GitHub sign-in can see (#317).
export const workspaceMember = sqliteTable(
  "workspace_member",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("workspace_member_workspace_user_unique").on(table.workspaceId, table.userId),
    index("workspace_member_user_idx").on(table.userId),
  ],
);

// Better Auth's organization plugin insists on an invitation table, so it stays, but nothing
// writes it: membership comes from GitHub (#317) and the invite endpoints are off (auth.ts).
export const workspaceInvitation = sqliteTable(
  "workspace_invitation",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    status: text("status").notNull().default("pending"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("workspace_invitation_workspace_idx").on(table.workspaceId),
    index("workspace_invitation_email_idx").on(table.email),
  ],
);

// A GitHub App installation (an org or a personal account). Its first installation id is the primary
// key, also after the App is installed there again (installation_github_id), and its workspace points back here (workspace.installation_id), one each. Rows are written
// by the Setup URL callback and by installation webhooks (src/github/installations.ts); deleting one
// deletes its workspace.
export const githubInstallation = sqliteTable("github_installation", {
  id: integer("id").primaryKey({ autoIncrement: false }),
  accountId: integer("account_id").notNull(),
  accountLogin: text("account_login").notNull(),
  // 'Organization', 'User' or 'Enterprise', as GitHub reports it. An Enterprise install only
  // reads its enterprise's billing (src/github/enterprise.ts): it has no workspace, repos or webhooks, and
  // its account_login is the enterprise's slug.
  accountType: text("account_type").notNull(),
  // 'all' or 'selected': whether the App sees every repo in the account or a chosen list.
  repositorySelection: text("repository_selection").notNull().default("all"),
  suspendedAt: integer("suspended_at", { mode: "timestamp_ms" }),
  // When the App was uninstalled. The row stays with its workspace, which is inactive until the App
  // is installed again (src/github/installation-ids.ts) or an owner deletes it. suspendedAt is set too, so whatever
  // skips a suspended installation skips this one.
  uninstalledAt: integer("uninstalled_at", { mode: "timestamp_ms" }),
  // The permissions the account granted, by GitHub's name ("pull_requests": "write"), from
  // installation webhooks and the hourly GET /app/installations. Null until one says. Compared
  // with what the App asks for (src/github/app-permissions.ts) to tell owners to accept new ones.
  permissions: text("permissions", { mode: "json" }).$type<Record<string, string>>(),
  // When GitHub's view in this row was observed (a webhook's receivedAt, or a GET
  // /user/installations read). The queue is unordered and retries, so an older observation
  // never overwrites a newer one.
  githubStateAt: integer("github_state_at", { mode: "timestamp_ms" }),
  // The GitHub user id of whoever installed the App (the `installation.created` webhook's sender).
  // They're the workspace's owner (src/github/memberships.ts). Null for installs from before #317.
  installerGithubId: integer("installer_github_id"),
  // When its repos were last read from GET /installation/repositories (src/github/repo-sync.ts),
  // or null when they never were.
  reposSyncedAt: integer("repos_synced_at", { mode: "timestamp_ms" }),
  ...timestamps,
});

// The ids GitHub gave an installation when the App was uninstalled and installed again, so all that's
// stored under its first id stays its own (src/github/installation-ids.ts). No rows for an
// installation that still has its first id; the highest one is its id on GitHub now.
export const installationGithubId = sqliteTable(
  "installation_github_id",
  {
    githubId: integer("github_id").primaryKey({ autoIncrement: false }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("installation_github_id_installation_idx").on(table.installationId)],
);

// The last 14 days of an installation's workflow runs, read from GitHub once when the App is
// installed (src/ingest/run-history.ts), so a new workspace can evaluate a provider against the
// runs it had before RelayRunner saw any webhooks. One row per installation; goes away with it.
export const runHistoryImport = sqliteTable("run_history_import", {
  installationId: integer("installation_id")
    .primaryKey({ autoIncrement: false })
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  // 'queued', 'running', 'done' or 'failed'.
  state: text("state").notNull(),
  // Runs written so far.
  runs: integer("runs").notNull().default(0),
  error: text("error"),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  ...timestamps,
});

// Which enterprise an org belongs to, learned from the enterprise's billing usage report (each row
// names its org), so an org that shares its enterprise's minutes is judged against them. Kept
// across months: an org with no usage this month is still in its enterprise.
export const githubEnterpriseOrganization = sqliteTable("github_enterprise_organization", {
  // The org's GitHub account id. An org belongs to at most one enterprise.
  organizationId: integer("organization_id").primaryKey({ autoIncrement: false }),
  // The enterprise's installation (a github_installation row with account_type 'Enterprise').
  enterpriseInstallationId: integer("enterprise_installation_id")
    .notNull()
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  ...timestamps,
});

// Orgs whose enterprise is on a GitHub Enterprise Cloud trial, which includes fewer Actions minutes
// than the paid plan. GitHub's API doesn't say an enterprise is on a trial, so an owner or admin
// says so in Settings › GitHub (src/providers/minutes/enterprise-trial.ts).
export const enterpriseTrial = sqliteTable("enterprise_trial", {
  // The org's own installation, not the enterprise's: a workspace only answers for its own org.
  installationId: integer("installation_id")
    .primaryKey({ autoIncrement: false })
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  // After this, the org is judged on the paid plan's minutes again.
  endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
  ...timestamps,
});

// The included Actions minutes a workspace says its GitHub account has, when they aren't the plan's
// usual number: a custom deal, or GitHub changing its amounts. An owner or admin sets it in
// Settings › GitHub (src/providers/minutes/included-minutes-setting.ts).
export const includedMinutes = sqliteTable("included_minutes", {
  // The org's own installation, not its enterprise's, as in enterprise_trial.
  installationId: integer("installation_id")
    .primaryKey({ autoIncrement: false })
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  minutes: integer("minutes").notNull(),
  // The plan it was set for (IncludedMinutesSetting.plan). It stops counting on another plan.
  plan: text("plan").notNull(),
  ...timestamps,
});

// A repository an installation can see, mirrored from GitHub so activity can name its repo and
// tell public from private. RelayRunner doesn't manage repos and there is no opt-in: a job that
// asks for `runs-on: relayrunner` from a connected installation is the opt-in. Rows are written by
// webhooks (src/github/repositories.ts) and go away with their installation.
export const githubRepository = sqliteTable(
  "github_repository",
  {
    // GitHub's repository id, stable across renames and transfers.
    id: integer("id").primaryKey({ autoIncrement: false }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // owner/name, as of the latest event.
    fullName: text("full_name").notNull(),
    private: integer("private", { mode: "boolean" }).notNull(),
    // Set when the installation lost access (repo removed from the selection, deleted, or
    // transferred away). Kept as a tombstone rather than deleted, so a retried "added" that lands
    // after a newer "removed" can't bring the repo back. See githubStateAt.
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
    // When the event behind this row's state was received. Older events never overwrite newer ones.
    githubStateAt: integer("github_state_at", { mode: "timestamp_ms" }).notNull(),
    // GitHub's last push, and whether the repo is archived or a fork. Installation events don't
    // carry them, so they're null until GET /installation/repositories (src/github/repo-sync.ts)
    // or a `repository` event fills them in. Lists of an account's repos sort by the last push.
    pushedAt: integer("pushed_at", { mode: "timestamp_ms" }),
    archived: integer("archived", { mode: "boolean" }),
    fork: integer("fork", { mode: "boolean" }),
    ...timestamps,
  },
  (table) => [index("github_repository_installation_idx").on(table.installationId)],
);

// Better Auth's device authorization plugin: one row per `relayrunner connect` sign-in in flight.
// The CLI polls with device_code while the user approves user_code in the dashboard. The plugin
// deletes the row once the CLI redeems it.
export const deviceCode = sqliteTable("device_code", {
  id: text("id").primaryKey(),
  deviceCode: text("device_code").notNull().unique(),
  userCode: text("user_code").notNull().unique(),
  // Set when a signed-in user opens the approval page; only that user can approve or deny.
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  // 'pending', 'approved' or 'denied'.
  status: text("status").notNull(),
  lastPolledAt: integer("last_polled_at", { mode: "timestamp_ms" }),
  pollingInterval: integer("polling_interval"),
  clientId: text("client_id"),
  scope: text("scope"),
  // Set for an agent's code (OAuth device grant, src/auth/agent-auth.ts): the OAuth client it's for
  // and the resources (the MCP URL) its tokens are bound to. Null for `relayrunner connect`.
  oauthClientId: text("oauth_client_id"),
  resources: text("resources", { mode: "json" }).$type<string[]>(),
  // Where the CLI asked for the code from (src/machines/device-origin.ts), so the approval page can show it
  // and warn when it's far from whoever approves. Null when the request didn't say.
  requestIp: text("request_ip"),
  requestCountry: text("request_country"),
  requestCity: text("request_city"),
  ...timestamps,
});

// A machine RelayRunner can route jobs to. Two sources:
// - 'connect': enrolled with `relayrunner connect`; it authenticates with its own token, not a
//   user session, and runs one-job JIT runners the gateway mints. It belongs to its user (user_id),
//   not to a workspace (#318): it takes jobs in the workspaces its owner picked (machine_workspace,
//   #363). workspace_id is null.
// - 'github': a self-hosted runner already registered in a connected org (#159) or on one of its
//   repos (#162).
//   RelayRunner never talks to the machine: it reads the runner's status from GitHub and steers
//   jobs to it with routing_label, a label it added to the runner on GitHub. token_hash and
//   enrollment_hash stay null. It is the org's, so it belongs to its installation's one workspace
//   (workspace_id) and goes with it; user_id is null.
//
// For 'connect' machines: Enrollment runs in two steps (src/machines/machines.ts):
// approving the device code in the dashboard creates the row with enrollment_hash set, and the
// CLI's claim fills in os/arch and token_hash and clears enrollment_hash. Revoking keeps the row
// so past routes can still name the machine. Pausing (paused_at) keeps it out of routing only.
export const machine = sqliteTable(
  "machine",
  {
    id: text("id").primaryKey(),
    // 'github' only: the workspace of the installation the runner is registered in.
    workspaceId: text("workspace_id").references(() => workspace.id, { onDelete: "cascade" }),
    // 'connect' only (always set there): the user who enrolled it and owns it. Only they pause,
    // rename, share or revoke it. Deleting the user deletes their machines.
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // The protocol's values (linux, macos, windows; x64, arm64, arm). Null until claimed.
    os: text("os"),
    arch: text("arch"),
    // The machine's second place for jobs, a VM per job (the hello's `isolated`). Null without one.
    isolatedOs: text("isolated_os"),
    isolatedArch: text("isolated_arch"),
    // The size of each job's VM (the hello's `vm`). Null when jobs run on the machine itself.
    vmCpus: integer("vm_cpus"),
    vmMemoryGb: integer("vm_memory_gb"),
    // How much each repo's tool cache and Docker disk may hold between that VM's jobs (the hello's
    // `vm.cacheGb`, `vm.dockerCacheGb`), 0 when turned off. Null from CLIs that don't say.
    vmCacheGb: integer("vm_cache_gb"),
    vmDockerCacheGb: integer("vm_docker_cache_gb"),
    // SHA-256 (hex) of the machine token. The token itself is only ever shown to the CLI.
    tokenHash: text("token_hash").unique(),
    // SHA-256 (hex) of the token the gateway sent to replace it on the machine's last connect,
    // until the CLI says it saved it (src/durable-objects/machine-link.ts). Both work meanwhile.
    pendingTokenHash: text("pending_token_hash").unique(),
    // SHA-256 (hex) of the device code that approved this machine, while the claim is pending.
    enrollmentHash: text("enrollment_hash").unique(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    // Set while the machine is paused: it stays connected and enrolled, but routing skips it.
    // pausedBy is the user who paused it, or null when the machine paused itself from its CLI.
    pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
    pausedBy: text("paused_by").references(() => user.id, { onDelete: "set null" }),
    // 'connect' or 'github' (above).
    source: text("source").notNull().default("connect"),
    // Whose jobs it takes (MACHINE_SHARING, #237): 'only_me' (only jobs of runs its owner,
    // userId, started, re-runs included) or 'anyone'. One setting for every workspace the machine
    // is in. Only the owner changes it. Connected machines start as 'only_me';
    // runners added from GitHub are the org's shared runners and start as 'anyone'.
    sharing: text("sharing").$type<MachineSharing>().notNull().default("only_me"),
    // 'github' only: the installation whose org the runner is registered in, GitHub's runner id,
    // the label RelayRunner added to it (`rr-runner-<hex>`), and the runner's labels as last read
    // from GitHub (JSON array), for when GitHub can't be reached.
    installationId: integer("installation_id").references(() => githubInstallation.id, {
      onDelete: "set null",
    }),
    githubRunnerId: integer("github_runner_id"),
    // 'github' only: the repo a repo-level runner is registered on (GitHub's repository id), which
    // is the only repo whose jobs it takes. Null for a runner registered in the org.
    githubRepositoryId: integer("github_repository_id"),
    routingLabel: text("routing_label").unique(),
    githubLabels: text("github_labels"),
    // 'connect' only: the device the CLI reported on its last hello (#165). Each part is its own
    // typed column, never a display string. Null when the CLI didn't report it (older CLIs) or
    // couldn't read it. laptop, desktop, server, vm or unknown.
    deviceKind: text("device_kind"),
    // A display name ("MacBook Pro") and the raw identifier it came from ("Mac15,9").
    deviceModel: text("device_model"),
    deviceModelId: text("device_model_id"),
    chip: text("chip"),
    cpuCores: integer("cpu_cores"),
    memoryMb: integer("memory_mb"),
    osVersion: text("os_version"),
    deviceReportedAt: integer("device_reported_at", { mode: "timestamp_ms" }),
    // 'connect' only: the relayrunner CLI version from its last hello, such as "0.7.0". Null for
    // CLIs older than 0.7.0, which don't send it.
    cliVersion: text("cli_version"),
    // 'connect' only: the Mac app's version, such as "0.2.0", when the Mac app runs the CLI. Null
    // for a CLI run on its own, or one older than this column.
    macAppVersion: text("mac_app_version"),
    // 'connect' only: the actions/runner version from its last hello, such as "2.330.0": the one
    // `connect` installed when it started. Null until a CLI with this column says hello.
    runnerVersion: text("runner_version"),
    ...timestamps,
  },
  (table) => [
    index("machine_workspace_idx").on(table.workspaceId),
    index("machine_user_idx").on(table.userId),
    index("machine_github_runner_idx").on(table.installationId, table.githubRunnerId),
  ],
);

// Operator pings already posted from the operator-pings queue (src/operator/operator-pings.ts), by
// what they were about, such as `signup:<user id>` or `first_machine:<workspace id>`, so a repeated
// queue message posts nothing.
export const operatorPingSent = sqliteTable("operator_ping_sent", {
  key: text("key").primaryKey(),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull(),
});

// App installs and uninstalls held a couple of minutes before their operator ping, so related ones
// post together (src/operator/install-pings.ts). Rows go once posted. An uninstall's row carries what
// the ping says, since its workspace may be deleted by then, so there's no foreign key.
export const operatorInstallPing = sqliteTable("operator_install_ping", {
  // `install:<workspace id>` or `uninstall:<workspace id>`, its operator_ping_sent key once posted.
  key: text("key").primaryKey(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
  data: text("data", { mode: "json" }).$type<InstallPing>().notNull(),
});

// When each person first ran the Mac app (a hello with macAppVersion from a machine they own), so
// operators hear about it once (src/operator/operator-pings.ts). Written by MachineLink the first
// time one of their machines says hello from the Mac app.
export const macAppFirstUse = sqliteTable(
  "mac_app_first_use",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    machineId: text("machine_id").references(() => machine.id, { onDelete: "set null" }),
    macAppVersion: text("mac_app_version").notNull(),
    firstUsedAt: integer("first_used_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("mac_app_first_use_at_idx").on(table.firstUsedAt)],
);

// Which workspaces a connected machine takes jobs in (#363). Its owner picks them on /device, from
// the Runners page and with `relayrunner workspaces`. A row only counts while the owner is still a
// member there (src/machines/machines.ts inWorkspace), and membership sync deletes the rows for a workspace
// the owner leaves. Adopted GitHub runners don't use this: they have machine.workspace_id.
export const machineWorkspace = sqliteTable(
  "machine_workspace",
  {
    machineId: text("machine_id")
      .notNull()
      .references(() => machine.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.machineId, table.workspaceId] }),
    index("machine_workspace_workspace_idx").on(table.workspaceId),
  ],
);

// A GitHub Actions job in a run that RelayRunner routed, for the dashboard's Activity page. A run
// is ours once its `runs-on: relayrunner` pick job arrives (kind 'pick'). Every other job in that
// run is stored too (kind 'job'): those are the real work, and GitHub has already resolved their
// `runs-on` to the pick's answer, so `labels` is the runner RelayRunner selected. Jobs from runs
// with no pick are never stored. Rows are written by workflow_job webhooks (src/ingest/jobs.ts) and go
// away with their installation, or after 90 days (src/ingest/retention.ts).
export const workflowJob = sqliteTable(
  "workflow_job",
  {
    // GitHub's job id. A re-run gets new job ids under the same run id.
    id: integer("id").primaryKey({ autoIncrement: false }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    // owner/name when the job was last seen.
    repositoryFullName: text("repository_full_name").notNull(),
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    // 'pick' (asked for the relayrunner label: a relay, or a native check when native_check_job has
    // it) or 'job' (another job in a pick's run).
    kind: text("kind", { enum: ["pick", "job"] }).notNull(),
    workflowName: text("workflow_name"),
    name: text("name").notNull(),
    // The job's runs-on labels, as a JSON array. For a 'job' row this is the selected runner.
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    headBranch: text("head_branch"),
    headSha: text("head_sha").notNull(),
    // 'queued', 'in_progress' or 'completed' (GitHub also sends 'waiting'). Only moves forward:
    // the queue is unordered, so a late `queued` never rewinds a finished job.
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    // The runner that took the job, once one has.
    runnerName: text("runner_name"),
    // The machine a route sent this job to, set when the job's `queued` webhook claims its
    // `rr-<route id>` label. Null for jobs that ran on a GitHub label, and once the machine is
    // deleted.
    machineId: text("machine_id").references(() => machine.id, { onDelete: "set null" }),
    githubCreatedAt: integer("github_created_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    // Whether any of the job's own steps started (WorkflowJob.ranSteps). False: it ended in
    // GitHub's runner setup. Null when GitHub sent no steps.
    ranSteps: integer("ran_steps", { mode: "boolean" }),
    ...timestamps,
  },
  (table) => [
    // An installation's routed jobs, newest first, for the Activity log (the rowid, id, breaks ties).
    index("workflow_job_installation_kind_idx").on(
      table.installationId,
      table.kind,
      table.githubCreatedAt,
    ),
    index("workflow_job_run_idx").on(table.runId, table.kind),
    // The pick sweep's recent picks (src/routing/pick-sweep.ts).
    index("workflow_job_kind_created_idx").on(table.kind, table.githubCreatedAt),
    // Rescue sweeps need only queued jobs. Runner cleanup still needs every recent pick.
    index("workflow_job_queued_idx")
      .on(table.kind, table.githubCreatedAt)
      .where(sql`${table.status} = 'queued'`),
    // The jobs each machine is running, and clearing machine_id when a machine is deleted.
    index("workflow_job_machine_idx")
      .on(table.machineId, table.status)
      .where(sql`${table.machineId} is not null`),
  ],
);

// The 'pick' jobs that were native checks and not relays (src/routing/native-check-jobs.ts), noted
// when a pick runner claims one. A table of its own so workflow_job's writes don't depend on its
// migration, and with no foreign key because a job can be claimed before its webhook is stored. Rows
// go after 90 days (src/ingest/retention.ts).
export const nativeCheckJob = sqliteTable(
  "native_check_job",
  {
    // GitHub's job id.
    jobId: integer("job_id").primaryKey({ autoIncrement: false }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("native_check_job_created_idx").on(table.createdAt)],
);

// Every job in a connected repo, whatever runner took it (src/ingest/job-timings.ts). While a job is
// queued or running (completed_at null) the Runs page shows it live; once it finishes the usage
// report counts it: how many jobs finished in under a minute and what GitHub's round-up to whole
// minutes cost. Unlike workflow_job, this keeps jobs RelayRunner never saw a pick for. Written by
// each of the job's webhooks, rolled up into job_timing_daily by the hourly cron once its day is
// past the raw retention window (dropped 7 days after it was first seen if it never finished), and
// gone with the installation.
export const jobTiming = sqliteTable(
  "job_timing",
  {
    // GitHub's job id.
    id: integer("id").primaryKey({ autoIncrement: false }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    workflowName: text("workflow_name"),
    name: text("name").notNull(),
    // The job's runs-on labels, as a JSON array.
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    conclusion: text("conclusion"),
    runnerName: text("runner_name"),
    // With labels, decides the job's GitHub rate when the report is read (runnerClass).
    runnerGroupName: text("runner_group_name"),
    // The machine a route sent the job to, set with workflow_job's by setJobMachine (src/ingest/jobs.ts),
    // since the job's `rr-<route id>` label stops naming a machine once the route goes. Job times
    // (src/reports/environments.ts) report it as its own environment.
    machineId: text("machine_id"),
    // When GitHub queued the job, for the wait before a runner took it: its `queued` webhook's time,
    // or when GitHub created it if that webhook wasn't stored (src/ingest/live-rows.ts).
    queuedAt: integer("queued_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    // The CPU and memory it used, as its connected machine reported when the job ended. Only
    // machines whose CLI samples report it.
    usage: text("usage", { mode: "json" }).$type<JobUsage>(),
    // From the `completed` webhook's steps: whether any of the job's own steps started (false
    // when the runner never got past "Set up job"), and the first step that failed. Null when
    // GitHub sent no steps, or none failed.
    ranSteps: integer("ran_steps", { mode: "boolean" }),
    failedStep: text("failed_step"),
    // Each step that ran, as [name, seconds], from the `completed` webhook. Read with
    // src/reports/step-phases.ts to split a job's time into setup items and work. Null
    // when GitHub sent no steps.
    steps: text("steps", { mode: "json" }).$type<StepTime[]>(),
    // What the job cost the workspace (src/ingest/job-cost.ts), set when it finishes: an estimate
    // first, made final later from a Credits receipt or a provider's usage report. Null for jobs
    // finished before these columns existed, for pick jobs, and for jobs no runner ran.
    // How it was paid for: USAGE_TYPE (1 credits, 2 subscription, 3 github, 4 machine, 5 byok).
    usageType: integer("usage_type"),
    // The provider that ran it, as the cost read it (`github`, `blacksmith`, `machine`, ...).
    provider: text("provider"),
    // Millionths of a US dollar the workspace paid, after included minutes. On Credits, the sale
    // at the sell price, never RelayRunner's purchase price.
    costMicros: integer("cost_micros"),
    // The list-price part a free tier or plan allowance covered. Null until allowances are counted.
    includedMicros: integer("included_micros"),
    // How sure cost_micros is: COST_BASIS (1 estimated, 2 calculated, 3 reported, 4 receipt,
    // 5 free). An estimate never overwrites reported or receipt.
    costBasis: integer("cost_basis"),
    // The lease (runner_request) whose receipt set the cost, on Credits.
    requestId: text("request_id"),
    ...timestamps,
  },
  (table) => [
    // The usage report and job times: one workspace's installations over a time range.
    index("job_timing_installation_idx").on(table.installationId, table.completedAt),
    // Each machine's recent jobs, for its card on the Runners page. Partial: most jobs never ran
    // on a machine.
    index("job_timing_machine_idx")
      .on(table.machineId, table.completedAt)
      .where(sql`${table.machineId} is not null`),
    // One job's recent runs, for the job times detail.
    index("job_timing_job_idx").on(
      table.repositoryId,
      table.workflowName,
      table.name,
      table.completedAt,
    ),
    // The retention purge, across all installations.
    index("job_timing_completed_idx").on(table.completedAt),
    // The purge of jobs GitHub never said finished. Partial: almost every row has finished.
    index("job_timing_unfinished_idx")
      .on(table.createdAt)
      .where(sql`${table.completedAt} is null`),
    // One run's jobs, for its row on the Runs page.
    index("job_timing_run_idx").on(table.runId, table.runAttempt),
  ],
);

/**
 * What a workspace's finished jobs cost, per UTC day, how they were paid for, provider and repo:
 * job_timing's cost columns (src/ingest/job-cost.ts) summed by src/ingest/cost-days.ts. Rows land
 * when job_timing's raw rows roll up, and from every un-rolled day just before an installation is
 * deleted, so spend history outlives both. Never purged, and no foreign key: like receipts, it
 * survives an uninstall and is found again by github_account_id.
 */
export const costDay = sqliteTable(
  "cost_day",
  {
    installationId: integer("installation_id").notNull(),
    // The installation's GitHub account, to find the history after the workspace was deleted.
    githubAccountId: integer("github_account_id").notNull(),
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    // job_timing.usage_type: USAGE_TYPE in src/ingest/job-cost.ts.
    usageType: integer("usage_type").notNull(),
    provider: text("provider").notNull(),
    // 0 for cost no job row accounts for (a Credits receipt whose job row is missing).
    repositoryId: integer("repository_id").notNull(),
    jobs: integer("jobs").notNull(),
    // Millionths of a US dollar the workspace paid, after included minutes.
    costMicros: integer("cost_micros").notNull(),
    // The list-price part included minutes covered. Gross is cost plus included.
    includedMicros: integer("included_micros").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.installationId,
        table.day,
        table.usageType,
        table.provider,
        table.repositoryId,
      ],
    }),
    // An account's spend over a range, across its installations.
    index("cost_day_github_account_id_day_idx").on(table.githubAccountId, table.day),
  ],
);

// Finished jobs past job_timing's raw retention, summed per UTC day and per the columns the usage
// report groups by (src/ingest/job-timings.ts), so its 90-day range costs a row per day and runner kind
// rather than a row per job. The hourly cron moves each day out of job_timing in one transaction,
// so a job is counted in one table or the other, never both. Purged once past the report's range.
export const jobTimingDaily = sqliteTable(
  "job_timing_daily",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    repositoryId: integer("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    // Empty for none, so the key's columns are never null.
    runnerGroupName: text("runner_group_name").notNull().default(""),
    jobs: integer("jobs").notNull(),
    shortJobs: integer("short_jobs").notNull(),
    runMs: integer("run_ms").notNull(),
    billedMinutes: integer("billed_minutes").notNull(),
    shortBilledMinutes: integer("short_billed_minutes").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.installationId,
        table.day,
        table.repositoryId,
        table.labels,
        table.runnerGroupName,
      ],
    }),
    // The retention purge, across all installations.
    index("job_timing_daily_day_idx").on(table.day),
  ],
);

// Jobs a pick routed and their billed minutes, per installation and UTC day, for the Usage page's
// "Jobs routed" and "Minutes routed" past job_timing's raw retention. The hourly rollup adds each
// day as it leaves job_timing (src/reports/routed-jobs.ts), so a job is counted in one table or the
// other. Unlike the other rollups it is never purged: it is the lasting count of what the router
// did. Goes away with its installation.
export const routedJobDay = sqliteTable(
  "routed_job_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    jobs: integer("jobs").notNull().default(0),
    billedMinutes: integer("billed_minutes").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.installationId, table.day] })],
);

// The shared job rollup (src/ingest/job-rollup.ts): every finished job that wasn't skipped and isn't
// a pick, summed per installation, UTC hour, runner, route step and whether a runner ran it, so
// reports read a few rows instead of every job. job_rollup_hour holds the last
// JOB_ROLLUP_HOURLY_DAYS days, then each day moves to job_rollup_day, which is kept for good.
// job_rollup_state says how far each installation is built and which days to build again. Each
// installation's rows are rebuilt from job_timing by its installation task, writing only rows that
// changed, never from the webhook path. Every measure adds up across rows, histograms included
// (src/ingest/job-histogram.ts). The hour and state rows go away with their installation;
// job_rollup_day is spend history, like cost_day, and outlives it.
const jobRollupKey = {
  // Key columns are never null ('' or 0 instead): SQLite's primary key treats each null as
  // different, so an upsert would never find its row.
  // The runner environment, environmentFor(labels, runner group, machine).key: `machine:<id>`,
  // `github:linux-2-core`, `blacksmith:<label>`, `modal:4cpu`... Never the raw labels, which a
  // machine route or a sandbox provider makes unique to each job. For recorded per-second
  // spend, rollupRunner stores [key, "costed"] as JSON to separate it from unpriced time.
  runner: text("runner").notNull(),
  // job_timing's cost provider and usage type (USAGE_TYPE), or '' and 0 when it has none.
  provider: text("provider").notNull(),
  usageType: integer("usage_type").notNull(),
  // 1 when the repo is public, 0 when it's private or RelayRunner has no row for it. Read when the
  // row is built.
  public: integer("public").notNull(),
  // The runner order step of the pick that routed the job ('machine', 'github', ...), 'unknown'
  // for a pick that named no step, and '' for a job RelayRunner only observed.
  step: text("step").notNull(),
  // 1 when a runner started the job (RAN_ON_RUNNER); 0 when it ended without one. The job cap
  // counts both; most reports read 1 only.
  ran: integer("ran").notNull(),
};

// The rollup's counters (COUNTERS in src/ingest/job-rollup-rows.ts), on every one of its tables.
const jobRollupCounters = {
  jobs: integer("jobs").notNull().default(0),
  succeeded: integer("succeeded").notNull().default(0),
  // Failed or timed out.
  failed: integer("failed").notNull().default(0),
  // Anything else that ended: cancelled, mostly.
  cancelled: integer("cancelled").notNull().default(0),
  // Failed before any of its own steps ran (RUNNER_FAILED).
  runnerFailures: integer("runner_failures").notNull().default(0),
  // Ran under SHORT_JOB_SECONDS.
  shortJobs: integer("short_jobs").notNull().default(0),
  // Start to finish, summed.
  runMs: integer("run_ms").notNull().default(0),
  // Each job's run time rounded up to a whole minute, at least one (BILLED_MINUTES), summed, and
  // the same for short jobs only.
  roundedMinutes: integer("rounded_minutes").notNull().default(0),
  shortRoundedMinutes: integer("short_rounded_minutes").notNull().default(0),
  // Queued to started, summed over the jobs that ran and whose queue time is known (waited_jobs).
  waitMs: integer("wait_ms").notNull().default(0),
  waitedJobs: integer("waited_jobs").notNull().default(0),
  // job_timing's cost_micros and included_micros, summed over the jobs that have them
  // (costed_jobs); estimated_jobs of those are still estimates (COST_BASIS.estimated).
  costMicros: integer("cost_micros").notNull().default(0),
  includedMicros: integer("included_micros").notNull().default(0),
  costedJobs: integer("costed_jobs").notNull().default(0),
  estimatedJobs: integer("estimated_jobs").notNull().default(0),
  // Rounded minutes of jobs that ran with no cost, for a reader to price with its minute rate.
  unpricedMinutes: integer("unpriced_minutes").notNull().default(0),
};

const jobRollupMeasures = {
  // The runs-on labels (job_timing's JSON text) and runner group of one of the row's jobs, the
  // lowest in sort order: what a reader prices unpriced minutes with (minuteRate) and shows. Not
  // part of the key.
  labels: text("labels").notNull(),
  runnerGroupName: text("runner_group_name").notNull(),
  ...jobRollupCounters,
  // Histograms over JOB_HISTOGRAM_EDGES: bucket index to jobs, non-empty buckets only. Run times
  // of jobs that succeeded, of jobs that ran and didn't, and waits of jobs that ran.
  okRunHist: text("ok_run_hist", { mode: "json" })
    .$type<Record<number, number>>()
    .notNull()
    .default({}),
  otherRunHist: text("other_run_hist", { mode: "json" })
    .$type<Record<number, number>>()
    .notNull()
    .default({}),
  waitHist: text("wait_hist", { mode: "json" })
    .$type<Record<number, number>>()
    .notNull()
    .default({}),
};

export const jobRollupHour = sqliteTable(
  "job_rollup_hour",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    ...jobRollupKey,
    // The UTC hour the jobs finished in.
    hour: integer("hour", { mode: "timestamp_ms" }).notNull(),
    ...jobRollupMeasures,
  },
  (table) => [
    primaryKey({
      columns: [
        table.installationId,
        table.hour,
        table.runner,
        table.provider,
        table.usageType,
        table.public,
        table.step,
        table.ran,
      ],
    }),
  ],
);

// job_rollup_hour's rows past JOB_ROLLUP_HOURLY_DAYS, per UTC day, and with cost_day the record of
// what workspaces spent (REL-50): cost_micros and included_micros are job_timing's, so on Credits
// the sale price charged, never what RelayRunner paid. Never purged, and no foreign key: before an
// installation is deleted, everything its rollup would hold is written here in the same batch
// (jobRollupFlush), and it can still be found by github_account_id, like cost_day and receipt.
export const jobRollupDay = sqliteTable(
  "job_rollup_day",
  {
    installationId: integer("installation_id").notNull(),
    // The installation's GitHub account, to find the history after the workspace was deleted.
    githubAccountId: integer("github_account_id").notNull(),
    ...jobRollupKey,
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    ...jobRollupMeasures,
  },
  (table) => [
    primaryKey({
      columns: [
        table.installationId,
        table.day,
        table.runner,
        table.provider,
        table.usageType,
        table.public,
        table.step,
        table.ran,
      ],
    }),
    // An account's spend history, also after its workspace was deleted.
    index("job_rollup_day_account_idx").on(table.githubAccountId, table.day),
  ],
);

// The same jobs as job_rollup_hour that a runner ran (ran = 1), per UTC day and per repo, workflow
// and job (src/ingest/job-detail.ts): what the jobs were, where job_rollup_hour says when. Matrix
// legs share one row (matrixName). A day keeps its JOB_DETAIL_ROWS busiest rows by rounded
// minutes; the rest are summed into one row per runner with repository_id 0 and empty workflow and
// job, so the day's totals still add up. Built a day at a time once the day is over, and kept
// JOB_DETAIL_DAYS. Goes away with its installation.
export const jobDetailDay = sqliteTable(
  "job_detail_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    // Key columns are never null, as in job_rollup_hour.
    repositoryId: integer("repository_id").notNull(),
    // The workflow's name, or '' when GitHub sent none.
    workflow: text("workflow").notNull(),
    // The job's name, without a matrix leg's values.
    job: text("job").notNull(),
    // As in job_rollup_hour.
    runner: text("runner").notNull(),
    provider: text("provider").notNull(),
    usageType: integer("usage_type").notNull(),
    // 1 when a pick routed the jobs, 0 when RelayRunner only observed them.
    routed: integer("routed").notNull(),
    // Not part of the key: the repo's full name and whether it's public, and the runs-on labels and
    // runner group of one of the row's jobs, as in job_rollup_hour.
    repository: text("repository").notNull(),
    public: integer("public").notNull(),
    labels: text("labels").notNull(),
    runnerGroupName: text("runner_group_name").notNull(),
    ...jobRollupCounters,
    // Runs whose first job to finish (of those a runner ran) is one of the row's, so a run counts
    // once however many rows, days or attempts its jobs are in. Null on a day that isn't refilled yet.
    runs: integer("runs"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.installationId,
        table.day,
        table.repositoryId,
        table.workflow,
        table.job,
        table.runner,
        table.provider,
        table.usageType,
        table.routed,
      ],
    }),
  ],
);

export const jobRollupState = sqliteTable("job_rollup_state", {
  installationId: integer("installation_id")
    .primaryKey({ autoIncrement: false })
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  // Every hour before this is built. Starts at the oldest day job_timing still holds whole and
  // moves forward a day per run until it reaches today.
  builtThrough: integer("built_through", { mode: "timestamp_ms" }).notNull(),
  // Every UTC day of job_detail_day before this is built, a little behind built_through; null
  // until its first day is.
  detailBuiltThrough: integer("detail_built_through", { mode: "timestamp_ms" }),
  // Every built day of job_detail_day from this one on has its runs: the refill of older days moves
  // it back to the oldest day job_timing holds whole (refillDetailRuns). Null until that starts.
  detailRunsFrom: integer("detail_runs_from", { mode: "timestamp_ms" }),
  // UTC days before built_through whose jobs changed after they were built (a late `completed`, a
  // receipt, an import, a runner claimed), as day-start epoch ms: built again one per run.
  dirtyDays: text("dirty_days", { mode: "json" }).$type<number[]>().notNull().default([]),
  ...timestamps,
});

// A finished UTC day of an installation's jobs, as the rows a heavy report would read from job_timing
// for it (src/ingest/job-report-days.ts), so the report reads one row a day instead of every job.
// Built by the job rollup's runs once the day is over, and again when the day is marked dirty.
// Purged once its report no longer reads it. Goes away with its installation.
export const jobReportDay = sqliteTable(
  "job_report_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The SavedReport it holds (src/reports/saved-days.ts).
    report: text("report").notNull(),
    // The UTC midnight starting the day the jobs finished on, as epoch ms.
    day: integer("day").notNull(),
    // The SavedReport's version when it was built: a report reads only rows of its own version.
    version: integer("version").notNull(),
    // The report's rows as gzipped JSON in base64, or null when they're too long to save.
    rows: text("rows"),
  },
  (table) => [primaryKey({ columns: [table.installationId, table.report, table.day] })],
);

// How many jobs finished, by result, for Admin › Jobs (src/ingest/job-counts.ts). The hourly cron
// rebuilds the last few hours of job_count (each installation per hour) from job_timing, so no
// read grows with jobs. Kept as long as job_timing_daily. job_count_hour and job_count_day are no
// longer written (a third of the writes for the same numbers); they purge empty by March 2027.
// TODO: drop them then.
const jobCounters = {
  success: integer("success").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  cancelled: integer("cancelled").notNull().default(0),
};

// Every installation's jobs per UTC hour. No longer written.
export const jobCountHour = sqliteTable("job_count_hour", {
  hour: integer("hour", { mode: "timestamp_ms" }).primaryKey(),
  ...jobCounters,
});

// One installation's jobs per UTC hour: the chart, totals and breakdown.
export const jobCount = sqliteTable(
  "job_count",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    hour: integer("hour", { mode: "timestamp_ms" }).notNull(),
    ...jobCounters,
  },
  (table) => [
    primaryKey({ columns: [table.installationId, table.hour] }),
    // The 1-day breakdown across every installation, and the purge.
    index("job_count_hour_idx").on(table.hour),
  ],
);

// One installation's jobs per UTC day. No longer written.
export const jobCountDay = sqliteTable(
  "job_count_day",
  {
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    ...jobCounters,
  },
  (table) => [primaryKey({ columns: [table.day, table.installationId] })],
);

// How long jobs waited for a hosted runner to take them, per UTC day, runner and installation,
// rebuilt from job_timing once a day (src/ingest/runner-waits.ts). Kept past job_timing's raw
// retention. Holds no repo, workflow or label text: a runner is its provider, platform and vCPUs.
// Kept JOB_TIMING_RETENTION_DAYS like the other rollups, and goes away with its installation.
export const WAIT_BUCKETS = {
  under10s: 10_000,
  under30s: 30_000,
  under1m: 60_000,
  under2m: 120_000,
  under5m: 300_000,
  under15m: 900_000,
  over15m: Infinity,
} as const;
const waitBuckets = {
  under10s: integer("under_10s").notNull().default(0),
  under30s: integer("under_30s").notNull().default(0),
  under1m: integer("under_1m").notNull().default(0),
  under2m: integer("under_2m").notNull().default(0),
  under5m: integer("under_5m").notNull().default(0),
  under15m: integer("under_15m").notNull().default(0),
  over15m: integer("over_15m").notNull().default(0),
} satisfies Record<keyof typeof WAIT_BUCKETS, unknown>;

export const runnerWaitDay = sqliteTable(
  "runner_wait_day",
  {
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    // `github` or a hosted provider's id.
    provider: text("provider").notNull(),
    // linux, arm, windows, windows-arm, macos, or other.
    platform: text("platform").notNull(),
    // 0 when the label doesn't say. The smallest runners have half of one.
    vcpus: real("vcpus").notNull(),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    jobs: integer("jobs").notNull().default(0),
    waitMs: integer("wait_ms").notNull().default(0),
    // Jobs per wait bucket, each column the jobs that waited under its time (and at least the
    // previous one's), so medians and percentiles can be read for any range without single jobs.
    ...waitBuckets,
    // Jobs whose runner failed them before any step ran.
    runnerFailures: integer("runner_failures").notNull().default(0),
  },
  (table) => [
    primaryKey({
      columns: [table.day, table.provider, table.platform, table.vcpus, table.installationId],
    }),
    // The cascade when an installation is removed; reads go by day.
    index("runner_wait_day_installation_idx").on(table.installationId),
  ],
);

// What each GitHub account spent on each priced hosted provider per UTC calendar month, at list
// prices, counted once when job_timing first records a job finished (src/providers/prices/provider-spend.ts). A
// hosted step with a spend limit reads its row when it's reached, so the check is one key lookup.
// An account whose provider resets on another day (provider_reset_day) has a second row for the
// period that day started, beside the calendar month's. Rows that start before
// JOB_TIMING_RETENTION_DAYS are purged hourly.
export const providerSpendMonth = sqliteTable(
  "provider_spend_month",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The UTC midnight starting the month, or the period from the provider's reset day.
    month: integer("month", { mode: "timestamp_ms" }).notNull(),
    provider: text("provider").notNull(),
    // Millionths of a dollar, so sums of per-minute prices stay whole numbers.
    usdMicros: integer("usd_micros").notNull().default(0),
    jobs: integer("jobs").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.installationId, table.month, table.provider] }),
    // The hourly purge of past months.
    index("provider_spend_month_month_idx").on(table.month),
  ],
);

/**
 * The day of the month (1 to 31, UTC) a provider's free minutes and monthly spend limit start over
 * for a GitHub account, when an owner or admin picked one
 * (src/providers/minutes/reset-days.ts).
 */
export const providerResetDay = sqliteTable(
  "provider_reset_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    day: integer("day").notNull(),
    ...timestamps,
  },
  (table) => [primaryKey({ columns: [table.installationId, table.provider] })],
);

/**
 * Every dollar a GitHub account has spent on each priced provider, kept alongside
 * provider_spend_month and never purged, for spend limits set as a one-time limit
 * (src/providers/prices/provider-spend.ts). Resetting the limit sets reset_micros to the total so
 * far: the spend that counts is usd_micros minus reset_micros.
 */
export const providerSpendTotal = sqliteTable(
  "provider_spend_total",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // Millionths of a dollar, like provider_spend_month.
    usdMicros: integer("usd_micros").notNull().default(0),
    resetMicros: integer("reset_micros").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.installationId, table.provider] })],
);

// One attempt of a GitHub Actions workflow run in a connected repo, from workflow_run webhooks
// (src/reports/runs.ts), for the Runs page: what started it and how it ended. Its jobs' times come from
// job_timing. Purged with job_timing, and goes away with its installation.
export const workflowRun = sqliteTable(
  "workflow_run",
  {
    // GitHub's run id. Every attempt of a run shares it.
    id: integer("id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    workflowName: text("workflow_name"),
    // The workflow's id and file (.github/workflows/ci.yml). Null for runs stored before signals.
    workflowId: integer("workflow_id"),
    workflowPath: text("workflow_path"),
    // The repo's default branch when the run was seen, so signals can leave it out.
    defaultBranch: text("default_branch"),
    // The commit or PR title GitHub shows for the run.
    displayTitle: text("display_title"),
    // What triggered it: push, pull_request, schedule, workflow_dispatch, ...
    event: text("event").notNull(),
    actorLogin: text("actor_login"),
    // Who started the run (github.actor) and this attempt (github.triggering_actor), by GitHub
    // account id and login (#241). The id matches a member's GitHub sign-in. Null before #241.
    startedById: integer("started_by_id"),
    startedByLogin: text("started_by_login"),
    triggeredById: integer("triggered_by_id"),
    triggeredByLogin: text("triggered_by_login"),
    headBranch: text("head_branch"),
    headSha: text("head_sha").notNull(),
    pullRequestNumber: integer("pull_request_number"),
    // The coding agents the run came from (AgentIds in @relayrunner/api-types, comma-separated), from
    // the account that started it, then the co-author trailers in its head commit's message. Null
    // for none, and for runs stored before it was read.
    agent: text("agent"),
    // 'requested', 'queued', 'in_progress' or 'completed'.
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    htmlUrl: text("html_url"),
    runStartedAt: integer("run_started_at", { mode: "timestamp_ms" }),
    // The run's updated_at on GitHub. Deliveries are unordered, so a row only takes a newer one.
    githubUpdatedAt: integer("github_updated_at", { mode: "timestamp_ms" }).notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.id, table.runAttempt] }),
    // The Runs page: one workspace's installations over a time range.
    index("workflow_run_installation_idx").on(table.installationId, table.githubUpdatedAt),
    // The retention purge, across all installations.
    index("workflow_run_updated_idx").on(table.githubUpdatedAt),
    // Signals (src/reports/signals.ts): newer runs on the same branch, and the same commit's other runs.
    index("workflow_run_branch_idx").on(table.repositoryId, table.headBranch, table.runStartedAt),
    index("workflow_run_sha_idx").on(table.repositoryId, table.headSha),
  ],
);

// When each pull request opened, merged and closed, from the main App's pull_request deliveries,
// for the Usage page's Pull requests table. Pull requests with no delivery since this table began
// have no row.
export const pullRequest = sqliteTable(
  "pull_request",
  {
    repositoryId: integer("repository_id").notNull(),
    number: integer("number").notNull(),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryFullName: text("repository_full_name").notNull(),
    openedAt: integer("opened_at", { mode: "timestamp_ms" }),
    mergedAt: integer("merged_at", { mode: "timestamp_ms" }),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    // From deliveries since #1014; null on older rows. The login of the account that opened it, and
    // of its first assignee (who asked, when an agent's account opened it).
    authorLogin: text("author_login"),
    assigneeLogin: text("assignee_login"),
    // Its branch and the branch it merges into.
    headRef: text("head_ref"),
    baseRef: text("base_ref"),
    // Its size at the latest delivery: lines added and deleted, and files changed.
    additions: integer("additions"),
    deletions: integer("deletions"),
    changedFiles: integer("changed_files"),
    // The pull request's updated_at on GitHub. Deliveries are unordered, so a row only takes a newer one.
    githubUpdatedAt: integer("github_updated_at", { mode: "timestamp_ms" }).notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.number] }),
    index("pull_request_installation_idx").on(table.installationId),
  ],
);

// What the Signals page reports (src/reports/signals.ts), summed per UTC day, repo and subject (a workflow,
// or a workflow's job), so its 90-day range reads a few rows per day instead of every run. The
// hourly cron recomputes each active installation's current day from job_timing and
// workflow_run, so a late webhook still lands. Purged with job_timing_daily, and gone with the
// installation.
export const signalDay = sqliteTable(
  "signal_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // The UTC midnight starting the day the jobs finished on.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    // A SignalId, 'total' for every job the usage report counts, or 'by-person', 'by-workflow',
    // 'by-branch' or 'by-trigger' for the Breakdown, whose subject is that value. Only workflows
    // keep their repo: the other Breakdown rows have repository_id 0.
    signal: text("signal").notNull(),
    repositoryId: integer("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    // The workflow name, or "workflow › job". Empty on 'total' rows and the Breakdown's rest.
    subject: text("subject").notNull(),
    workflowPath: text("workflow_path"),
    // On queue-waits rows, the runner the jobs went to, as a Job times environment key, so the page
    // can open its panel: one machine when they all ran there, or else their labels' environment.
    runnerKey: text("runner_key"),
    // What the signal counts: runs, commits or jobs. Runs on Breakdown rows.
    count: integer("count").notNull(),
    // The job time the signal covers, and its estimated cost in USD.
    runMs: integer("run_ms").notNull(),
    cost: real("cost").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.installationId, table.day, table.signal, table.repositoryId, table.subject],
    }),
    // The retention purge, across all installations.
    index("signal_day_day_idx").on(table.day),
  ],
);

// The parts of the repo a pull request changes (src/checks/pull-request-paths.ts), for the Signals page:
// its files' top folders, and whether every file is docs. One row per pull request, read again
// when a newer run's head commit differs from the one read. Purged with signal_day, and gone with
// the installation.
export const pullRequestPaths = sqliteTable(
  "pull_request_paths",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    // The run's head commit when the files were read.
    headSha: text("head_sha").notNull(),
    // Distinct areas, such as "docs", "apps/web" or "/" for files at the root. Empty when the pull
    // request changes more files than GitHub lists.
    areas: text("areas", { mode: "json" }).$type<string[]>().notNull(),
    // Whether every changed file is docs. False when there were too many files to tell.
    docsOnly: integer("docs_only", { mode: "boolean" }).notNull(),
    readAt: integer("read_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.pullRequestNumber] }),
    // The retention purge, across all installations.
    index("pull_request_paths_read_idx").on(table.readAt),
  ],
);

// The failing tests each workflow's latest finished run on a pull request reported, for the comment
// that lists them (src/checks/failing-tests-comment.ts). Written once a run fails a test, and from
// then on by every later run of a workflow on that pull request, so fixed tests can be shown. Gone
// with the installation.
export const pullRequestTestFailures = sqliteTable(
  "pull_request_test_failures",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    // The workflow's id, or its name when GitHub sent no id.
    workflow: text("workflow").notNull(),
    headSha: text("head_sha").notNull(),
    // The run these came from. Deliveries are unordered, so a row only takes a newer run.
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    failing: text("failing", { mode: "json" })
      .$type<{ name: string; job: string; url: string }[]>()
      .notNull(),
    // Tests an earlier run failed that pass now.
    fixed: text("fixed", { mode: "json" }).$type<string[]>().notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.pullRequestNumber, table.workflow] }),
    index("pull_request_test_failures_installation_idx").on(table.installationId),
  ],
);

// The comment listing a pull request's failing tests: its id on GitHub, so later runs edit it, and
// the body last written, so an edit that changes nothing isn't sent. `dismissedAt` is set when
// someone deleted it, and then it isn't posted again on that pull request.
export const pullRequestTestComment = sqliteTable(
  "pull_request_test_comment",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    commentId: integer("comment_id"),
    body: text("body"),
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.pullRequestNumber] }),
    index("pull_request_test_comment_installation_idx").on(table.installationId),
  ],
);

// An automatic retry (src/routing/retries.ts): RelayRunner re-ran the relay of a run attempt whose routed
// job its runner failed, so the next attempt picks again. One row per retried attempt, written
// before the re-run is asked for, so a redelivered webhook can never retry twice. The next
// attempt's pick reads it to place the retry and keep the original attempt's starter.
export const jobRetry = sqliteTable(
  "job_retry",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    runId: integer("run_id").notNull(),
    // The attempt that failed. The retry is the next one.
    runAttempt: integer("run_attempt").notNull(),
    // The job that failed and the relay that was re-run.
    jobId: integer("job_id").notNull(),
    relayJobId: integer("relay_job_id").notNull(),
    // A RetryKind (@relayrunner/activity).
    kind: text("kind").notNull(),
    // Where the retry goes (RetryRunner).
    runner: text("runner").$type<RetryRunner>().notNull(),
    // Where the job failed: the runner order step, and the machine when it ran on one.
    failedStep: text("failed_step"),
    failedMachineId: text("failed_machine_id"),
    // Who started the failed attempt (github.triggering_actor). GitHub credits the re-run to the
    // App, so the retry's pick uses this instead.
    triggeredById: integer("triggered_by_id"),
    triggeredByLogin: text("triggered_by_login"),
    // 'requested' once GitHub took the re-run, 'failed' when it refused (with `error`).
    status: text("status", { enum: ["pending", "requested", "failed"] }).notNull(),
    error: text("error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("job_retry_attempt_idx").on(table.repositoryId, table.runId, table.runAttempt),
    // The daily cap: one workspace's retries over the last day.
    index("job_retry_workspace_idx").on(table.workspaceId, table.createdAt),
  ],
);

// The workspace's audit log for the Activity page: one append-only row per event, typed by
// @relayrunner/activity (src/reports/activity.ts writes and reads it). `data` holds the type's own fields
// as JSON. The id increases with time, so it orders the log and pages it. Rows go with their
// workspace or after 90 days (src/ingest/retention.ts), and a job's event goes with its workflow_job row.
export const activityEvent = sqliteTable(
  "activity_event",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // e.g. 'machine.connected' or 'job.routed'.
    type: text("type").notNull(),
    // What the event is about. Each is set for its own kind of event, for joining live state.
    machineId: text("machine_id").references(() => machine.id, { onDelete: "set null" }),
    jobId: integer("job_id").references(() => workflowJob.id, { onDelete: "cascade" }),
    // The user who did it. Null for things RelayRunner or a machine did on their own.
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // A workspace's log, newest first (the rowid, id, breaks ties).
    index("activity_event_workspace_time_idx").on(table.workspaceId, table.occurredAt),
    // One event per type per job, so a redelivered webhook never logs a job twice. Machine events
    // have no job id, and NULLs never collide.
    uniqueIndex("activity_event_job_idx").on(table.jobId, table.type),
    // One type over a time range, such as the free checks the Usage page sums.
    index("activity_event_type_idx").on(table.workspaceId, table.type, table.occurredAt),
    // One type over a time range across every workspace, for operator pings (src/operator/operator-pings.ts).
    index("activity_event_type_time_idx").on(table.type, table.occurredAt),
    // Clearing machine_id when a machine is deleted.
    index("activity_event_machine_idx")
      .on(table.machineId)
      .where(sql`${table.machineId} is not null`),
  ],
);

// Each job whose relay hands its runner to the Router (`blacksmith: auto`, or no inputs), by its
// repo, workflow file and relay job, with what the Router page set for it. A pick of such a job adds
// or touches its row (src/routing/auto-jobs.ts), so the Router page lists the jobs it can size. Rows go with
// their workspace.
export const autoJob = sqliteTable(
  "auto_job",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    repository: text("repository").notNull(),
    // The workflow file, such as `.github/workflows/ci.yml`, or the workflow's name when GitHub
    // didn't say. With the relay job, what identifies the job across renames of the workflow.
    workflowPath: text("workflow_path").notNull(),
    workflow: text("workflow"),
    // The relay's job in the caller workflow, such as `relay-test`.
    relayJob: text("relay_job").notNull(),
    // The job's size in vCPUs, or null for the workspace's (workspace.auto_size).
    size: integer("size"),
    // The relay's `cpus` input on the job's last pick, or null when it set none. It wins over size.
    cpus: integer("cpus"),
    // A runner order key to try before the rest of the order, or null for the order as it is.
    first: text("first"),
    // The providers a relay that names labels instead of `auto` pins the job to, as of its last pick,
    // or null for an auto relay. A pinned job runs on its labels, so size and first don't apply.
    pinned: text("pinned", { mode: "json" }).$type<string[]>(),
    updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
    // The job's last pick. 0 for a size saved before the job's repo routed (planAutoJobs), which
    // keeps it off the Router page until its first pick.
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("auto_job_identity_idx").on(
      table.workspaceId,
      table.repositoryId,
      table.workflowPath,
      table.relayJob,
    ),
  ],
);

// The runner orders repositories had of their own (#709), which their jobs walked instead of the
// workspace's (workspace.runner_order). Router configs took their place (repo_router): a row counts
// only while its repository isn't linked to one. Nothing adds rows.
export const repoRunnerOrder = sqliteTable(
  "repo_runner_order",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // GitHub's repository id, stable across renames, and its owner/name when the order was saved.
    repositoryId: integer("repository_id").notNull(),
    repository: text("repository").notNull(),
    // JSON RunnerOrder (@relayrunner/runner-order).
    runnerOrder: text("runner_order").notNull(),
    updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.repositoryId] })],
);

// A router config a workspace keeps under a name, such as `lite`, which a relay asks for with its
// `router` input (`router: lite`). Today it holds a runner order, which its jobs walk instead of
// their repository's own order or the workspace's: a full copy, like a repository's
// (repo_runner_order), with caps shared the same way (src/routing/runner-orders.ts). A relay that
// names a config the workspace doesn't have fails.
export const routerConfig = sqliteTable(
  "router_config",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // Lowercase letters, digits and hyphens (routerNameOf in @relayrunner/runner-order).
    name: text("name").notNull(),
    // JSON RunnerOrder (@relayrunner/runner-order).
    runnerOrder: text("runner_order").notNull(),
    updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.name] })],
);

// Which of a workspace's routers its jobs use when their relay names none, and what its first router,
// whose order is workspace.runner_order, is called (src/routing/runner-orders.ts). No row until
// someone changes either.
export const workspaceRouter = sqliteTable("workspace_router", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  // The name of one of the workspace's router configs. Null for the first router.
  defaultRouter: text("default_router"),
  // Null until someone renames it: FIRST_ROUTER_NAME in @relayrunner/runner-order.
  firstName: text("first_name"),
});

// The router a repository's jobs use when their relay names none (src/routing/runner-orders.ts). A
// repository that had its own order (repo_runner_order) got a router config of that order, and this
// row in its place. Nothing adds rows: a workflow names its router itself.
export const repoRouter = sqliteTable(
  "repo_router",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // GitHub's repository id, stable across renames, and its owner/name when its order was saved.
    repositoryId: integer("repository_id").notNull(),
    repository: text("repository").notNull(),
    // The name of one of the workspace's router configs, which a rename changes here too.
    router: text("router").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.repositoryId] })],
);

// How each pick walked its workspace's runner order (src/routing/routing.ts decideRoute), one row per pick
// (a run attempt can have several relay jobs, each routing its own job), so the Activity page can
// say why a run's jobs went where they did. Written by the PickRunner when it answers. A re-run of
// failed jobs reuses an earlier attempt's picks, so a job reads the newest row at or before its own
// attempt, matched by the label it runs on. Rows go with their workspace, or after 90 days
// (src/ingest/retention.ts).
export const routeDecision = sqliteTable(
  "route_decision",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    // The relay job the pick answered, by the runner protocol's job id, so a redelivered pick keeps
    // its first decision and each relay of an attempt keeps its own. Null before #661.
    pickJobId: text("pick_job_id"),
    // The provider that took the run (a runner order key: 'machine', 'github', 'depot' and so on), or
    // null when nothing fit.
    step: text("step"),
    // What the pick answered: a route's `rr-<id>`, or a GitHub or hosted provider's label. Null
    // when nothing fit.
    runner: text("runner"),
    // The earlier steps, in order, as [{key, reason}]. When the run went to a step the pick was
    // skipping, because nothing else could take it, every step, with that one marked lastResort.
    skipped: text("skipped", { mode: "json" })
      .$type<{ key: string; reason: string; paused?: string[]; lastResort?: true }[]>()
      .notNull(),
    // Providers the relay set that the order leaves out.
    notInOrder: text("not_in_order", { mode: "json" }).$type<string[]>().notNull(),
    // Whether the relay named no router and the walk was the repo's own runner order
    // (repo_runner_order) or the router config it's linked to (repo_router), instead of the
    // workspace's. False before #709.
    ownOrder: integer("own_order", { mode: "boolean" }).notNull().default(false),
    // The router config the relay asked for with its `router` input (router_config), or null
    // when it asked for none. Set too when the workspace had no config by that name.
    router: text("router"),
    // The relay's `machine` and `github` inputs, and each hosted provider's input it set, by id.
    machine: text("machine", { mode: "json" }).$type<string[]>().notNull(),
    github: text("github", { mode: "json" }).$type<string[]>().notNull(),
    hosted: text("hosted", { mode: "json" })
      .$type<Partial<Record<HostedProviderId, string[]>>>()
      .notNull()
      .default({}),
    // The message the relay failed with, when nothing fit.
    reason: text("reason"),
    // When every machine that fit was full and the job queued for a slot (Router.wait), instead of
    // getting a runner right away. Null for picks that didn't wait, and before #456.
    waitedAt: integer("waited_at", { mode: "timestamp_ms" }),
    // Who started the run (github.actor) and this attempt (github.triggering_actor), by GitHub
    // account id and login (#241). The id matches a member's GitHub sign-in. Null before #241.
    startedById: integer("started_by_id"),
    startedByLogin: text("started_by_login"),
    triggeredById: integer("triggered_by_id"),
    triggeredByLogin: text("triggered_by_login"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("route_decision_pick_idx").on(
      table.repositoryId,
      table.runId,
      table.runAttempt,
      table.pickJobId,
    ),
    // Operator pings (src/operator/operator-pings.ts): the decisions made in a window, and whether a
    // workspace had a run on a machine before. Admin › Workspaces (src/operator/admin-adoption.ts): each
    // workspace's first run on a machine, read from the index alone.
    index("route_decision_created_idx").on(table.createdAt),
    index("route_decision_step_workspace_idx").on(table.step, table.workspaceId, table.createdAt),
    // A workspace's decisions in a window (src/reports/route-decision-read.ts).
    index("route_decision_workspace_idx").on(table.workspaceId, table.createdAt),
  ],
);

// Which relay a route_decision was for. The job estimates (src/reports/job-estimates.ts) tell the
// relays of a run apart by it when they got the same runner, and a stuck job's re-run finds the relay
// that sent it (missedRelay in src/routing/retries.ts).
// A table of its own, because a new route_decision column would lose every pick between a deploy and
// its migration: Drizzle's inserts name every column. No row for a pick before #1366.
export const routeDecisionRelay = sqliteTable("route_decision_relay", {
  decisionId: integer("decision_id")
    .primaryKey({ autoIncrement: false })
    .references(() => routeDecision.id, { onDelete: "cascade" }),
  // The relay's job in the workflow, such as `relay-test (node 24)` (relayNameOf).
  job: text("job").notNull(),
});

// Routing decisions counted per workspace and UTC hour (src/ingest/route-decision-hours.ts), so reports
// over days read a few rows an hour instead of every route_decision. Rows go with their workspace, or
// after 90 days (src/ingest/retention.ts).
export const routeDecisionHour = sqliteTable(
  "route_decision_hour",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // The start of the UTC hour the decisions were made in.
    hour: integer("hour", { mode: "timestamp_ms" }).notNull(),
    // route_decision's step, or '' when nothing fit.
    step: text("step").notNull(),
    // 'failed' when nothing fit, 'waited' when the job queued for a machine, 'movedOn' when a skip
    // with a move reason sent it down the order, and otherwise 'first'.
    outcome: text("outcome").$type<keyof OutcomeCounts>().notNull(),
    // Why it moved on (MOVE_REASONS in packages/activity, as it was when the hour was built), or ''.
    reason: text("reason").$type<MoveReason | "">().notNull(),
    decisions: integer("decisions").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.hour, table.step, table.outcome, table.reason],
    }),
    // Rebuilding an hour, the cleanup, and reports over every workspace.
    index("route_decision_hour_hour_idx").on(table.hour),
  ],
);

// The hours of route_decision_hour that are built, for every workspace alike: [built_from,
// built_through). One row, with id 1.
export const routeDecisionHourState = sqliteTable("route_decision_hour_state", {
  id: integer("id").primaryKey({ autoIncrement: false }),
  builtFrom: integer("built_from", { mode: "timestamp_ms" }).notNull(),
  builtThrough: integer("built_through", { mode: "timestamp_ms" }).notNull(),
});

// GitHub Actions usage this billing cycle from each org's billing usage report (#116,
// src/providers/minutes/actions-billing.ts): one row per installation, cycle, repo and SKU, summed over the cycle's
// days and replaced on every poll. Keyed by installation, never workspace, because each GitHub
// account has its own included quota.
export const actionsUsage = sqliteTable(
  "actions_usage",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // Start of the billing cycle (UTC month).
    cycleStart: integer("cycle_start", { mode: "timestamp_ms" }).notNull(),
    // The repo's name within the org, as billing reports it ("" when GitHub omits it).
    repositoryName: text("repository_name").notNull(),
    // e.g. "Actions Linux", "Actions macOS".
    sku: text("sku").notNull(),
    unitType: text("unit_type").notNull(),
    // Minutes for runner SKUs.
    quantity: real("quantity").notNull(),
    // USD before and after GitHub's discounts (included quota, public repos, self-hosted).
    grossAmount: real("gross_amount").notNull(),
    netAmount: real("net_amount").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("actions_usage_row_idx").on(
      table.installationId,
      table.cycleStart,
      table.repositoryName,
      table.sku,
    ),
  ],
);

// Each UTC day's private-repo Actions minutes this cycle (Linux 2-core quota minutes), so the
// dashboard can project when an account's included minutes run out at its recent pace
// (src/providers/minutes/minutes-projection.ts). Every poll replaces the installation's rows, so only the
// current cycle is kept.
export const actionsUsageDay = sqliteTable(
  "actions_usage_day",
  {
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    // YYYY-MM-DD, UTC.
    day: text("day").notNull(),
    usedMinutes: real("used_minutes").notNull(),
  },
  (table) => [primaryKey({ columns: [table.installationId, table.day] })],
);

// Which GitHub accounts installed the opt-in RelayRunner Spend App, which reads org billing
// (src/github/spend-app.ts). Keyed by GitHub account, since it's installed apart from the main App and
// can come before it. Written by the Spend App's installation webhooks and reconciled hourly.
export const spendInstallation = sqliteTable("spend_installation", {
  accountId: integer("account_id").primaryKey({ autoIncrement: false }),
  accountLogin: text("account_login").notNull(),
  installationId: integer("installation_id").notNull(),
  suspendedAt: integer("suspended_at", { mode: "timestamp_ms" }),
  // When GitHub's view in this row was observed, so an older delivery never overwrites a newer one.
  githubStateAt: integer("github_state_at", { mode: "timestamp_ms" }).notNull(),
  ...timestamps,
});

// What the last billing poll of an installation found: its plan, its Actions budget, and whether
// usage could be read at all. One row per installation.
export const actionsBilling = sqliteTable("actions_billing", {
  installationId: integer("installation_id")
    .primaryKey({ autoIncrement: false })
    .references(() => githubInstallation.id, { onDelete: "cascade" }),
  // GET /orgs/{org} plan.name, e.g. "free", "team", "enterprise".
  plan: text("plan"),
  // The org's Actions budget in whole USD, and whether GitHub blocks jobs once it's spent. Null when
  // the org has no Actions budget.
  budgetAmount: integer("budget_amount"),
  budgetPreventFurtherUsage: integer("budget_prevent_further_usage", { mode: "boolean" }),
  // Why the latest poll couldn't read usage: "missing_permission" or "error". Null when it could.
  failure: text("failure"),
  error: text("error"),
  // The latest poll attempt, and the latest one that read usage.
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
  readAt: integer("read_at", { mode: "timestamp_ms" }),
  ...timestamps,
});

// Each successful poll's running total for the cycle, kept for 48 hours, so the minutes rule (#117)
// can see how fast an account is burning through its quota.
export const actionsUsageReading = sqliteTable(
  "actions_usage_reading",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    installationId: integer("installation_id")
      .notNull()
      .references(() => githubInstallation.id, { onDelete: "cascade" }),
    readAt: integer("read_at", { mode: "timestamp_ms" }).notNull(),
    // Start of the billing cycle (UTC month) the totals belong to.
    cycleStart: integer("cycle_start", { mode: "timestamp_ms" }).notNull(),
    usedMinutes: real("used_minutes").notNull(),
    grossAmount: real("gross_amount").notNull(),
    netAmount: real("net_amount").notNull(),
  },
  (table) => [
    index("actions_usage_reading_installation_idx").on(table.installationId, table.readAt),
    index("actions_usage_reading_read_idx").on(table.readAt),
  ],
);

// Agent sign-in (MCP server, apps/agents): the jwt and mcp plugins (auth.ts). Generated from
// Better Auth's own schema, so column names follow its fields. jwks holds the keys that sign agent
// access tokens; oauth_consent.reference_id is the agent_grant a consent was given for (below).
export const jwks = sqliteTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  alg: text("alg"),
  crv: text("crv"),
});

export const oauthClient = sqliteTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: integer("disabled", { mode: "boolean" }).default(false),
    skipConsent: integer("skip_consent", { mode: "boolean" }),
    enableEndSession: integer("enable_end_session", { mode: "boolean" }),
    subjectType: text("subject_type"),
    scopes: text("scopes", { mode: "json" }),
    clientCredentialsScopes: text("client_credentials_scopes", {
      mode: "json",
    }).default([]),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts", { mode: "json" }),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris", { mode: "json" }).notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris", { mode: "json" }),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: integer("backchannel_logout_session_required", {
      mode: "boolean",
    }),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types", { mode: "json" }),
    responseTypes: text("response_types", { mode: "json" }),
    requirePKCE: integer("require_pkce", { mode: "boolean" }),
    dpopBoundAccessTokens: integer("dpop_bound_access_tokens", {
      mode: "boolean",
    }).default(false),
    referenceId: text("reference_id"),
    metadata: text("metadata", { mode: "json" }),
  },
  (table) => [index("oauth_client_user_id_idx").on(table.userId)],
);

export const oauthResource = sqliteTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes", { mode: "json" }),
  customClaims: text("custom_claims", { mode: "json" }),
  dpopBoundAccessTokensRequired: integer("dpop_bound_access_tokens_required", {
    mode: "boolean",
  }).default(false),
  disabled: integer("disabled", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  policyVersion: integer("policy_version").default(1),
  metadata: text("metadata", { mode: "json" }),
});

export const oauthClientResource = sqliteTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: text("metadata", { mode: "json" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("oauth_client_resource_client_id_resource_id_uidx").on(
      table.clientId,
      table.resourceId,
    ),
    index("oauth_client_resource_client_id_idx").on(table.clientId),
    index("oauth_client_resource_resource_id_idx").on(table.resourceId),
  ],
);

export const oauthRefreshToken = sqliteTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, {
      onDelete: "set null",
    }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources", { mode: "json" }),
    requestedUserInfoClaims: text("requested_user_info_claims", {
      mode: "json",
    }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    revoked: integer("revoked", { mode: "timestamp_ms" }),
    rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: integer("rotation_replay_expires_at", {
      mode: "timestamp_ms",
    }),
    authTime: integer("auth_time", { mode: "timestamp_ms" }),
    confirmation: text("confirmation", { mode: "json" }),
    scopes: text("scopes", { mode: "json" }).notNull(),
  },
  (table) => [
    index("oauth_refresh_token_client_id_idx").on(table.clientId),
    index("oauth_refresh_token_session_id_idx").on(table.sessionId),
    index("oauth_refresh_token_user_id_idx").on(table.userId),
    index("oauth_refresh_token_authorization_code_id_idx").on(table.authorizationCodeId),
  ],
);

export const oauthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources", { mode: "json" }),
    requestedUserInfoClaims: text("requested_user_info_claims", {
      mode: "json",
    }),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, {
      onDelete: "cascade",
    }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    revoked: integer("revoked", { mode: "timestamp_ms" }),
    confirmation: text("confirmation", { mode: "json" }),
    scopes: text("scopes", { mode: "json" }).notNull(),
  },
  (table) => [
    index("oauth_access_token_client_id_idx").on(table.clientId),
    index("oauth_access_token_session_id_idx").on(table.sessionId),
    index("oauth_access_token_user_id_idx").on(table.userId),
    index("oauth_access_token_authorization_code_id_idx").on(table.authorizationCodeId),
    index("oauth_access_token_refresh_id_idx").on(table.refreshId),
  ],
);

export const oauthConsent = sqliteTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources", { mode: "json" }),
    requestedUserInfoClaims: text("requested_user_info_claims", {
      mode: "json",
    }),
    scopes: text("scopes", { mode: "json" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("oauth_consent_client_id_idx").on(table.clientId),
    index("oauth_consent_user_id_idx").on(table.userId),
  ],
);

export const oauthClientAssertion = sqliteTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

// Which workspaces an agent connection may read (agent-auth.ts). The workspace picker writes a
// grant before consent; the consent's reference_id (and its tokens') is the grant's id. A grant
// tied to the session that made it lets consent find it. Disconnecting an agent from one workspace
// deletes that workspace's row; the agent keeps the others.
export const agentGrant = sqliteTable(
  "agent_grant",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("agent_grant_session_id_idx").on(table.sessionId)],
);

export const agentGrantWorkspace = sqliteTable(
  "agent_grant_workspace",
  {
    grantId: text("grant_id")
      .notNull()
      .references(() => agentGrant.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // Whether the agent may change settings in this workspace (agent-auth.ts AGENT_WRITE_ROUTES).
    // Off until an owner or admin turns it on in Settings → Agents.
    canWrite: integer("can_write", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.grantId, table.workspaceId] }),
    index("agent_grant_workspace_workspace_id_idx").on(table.workspaceId),
  ],
);

// An agent platform an owner or admin trusts to sign in its agents without a person
// (auth/workload-grant.ts): its agents present a workload authorization grant signed by `issuer`
// and get tokens for `grant_id`, which belongs to the person who added it. `client_id` is the
// OAuth client its tokens name, so it lists in Settings → Agents like any other agent. The id is
// also the account identifier an agent may send as aud_tenant when the same issuer is trusted
// more than once. agent_ids, when set, limits it to those agents.
export const agentIssuer = sqliteTable(
  "agent_issuer",
  {
    id: text("id").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .unique()
      .references(() => agentGrant.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    agentIds: text("agent_ids", { mode: "json" }).$type<string[]>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("agent_issuer_issuer_idx").on(table.issuer)],
);

// Feedback from people (the dashboard's feedback popover) and agents (the MCP server's
// send_feedback tool), both through routes/feedback.ts, and emails to the feedback inbox
// (src/operator/email-feedback.ts), already sanitized and with secrets redacted.
// All but the emails are also emailed to FEEDBACK_EMAIL. grant_id and client_id are set for agents
// only, as plain text so the feedback outlives a disconnected agent; page is the dashboard path it
// was sent from. It goes with its user.
export const feedback = sqliteTable(
  "feedback",
  {
    id: text("id").primaryKey(),
    // None for an anonymous crash report from the Mac app, which records only its machine.
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").references(() => workspace.id, { onDelete: "set null" }),
    machineId: text("machine_id").references(() => machine.id, { onDelete: "set null" }),
    grantId: text("grant_id"),
    clientId: text("client_id"),
    category: text("category").notNull(),
    summary: text("summary").notNull(),
    details: text("details"),
    tool: text("tool"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    source: text("source", { enum: ["agent", "dashboard", "machine", "email"] })
      .notNull()
      .default("agent"),
    page: text("page"),
  },
  (table) => [
    index("feedback_user_id_created_at_idx").on(table.userId, table.createdAt),
    index("feedback_machine_id_created_at_idx").on(table.machineId, table.createdAt),
    index("feedback_created_at_idx").on(table.createdAt),
    index("feedback_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
  ],
);

// Who sent each piece of feedback that came in as an email (src/operator/email-feedback.ts). The
// address is whatever the email said, so it's never matched to a user. message_id is the email's
// Message-ID without its angle brackets, for finding it in Gmail.
export const feedbackEmail = sqliteTable("feedback_email", {
  feedbackId: text("feedback_id")
    .primaryKey()
    .references(() => feedback.id, { onDelete: "cascade" }),
  address: text("address").notNull(),
  name: text("name"),
  messageId: text("message_id"),
});

// Operators' own record of where a piece of feedback stands (the operator MCP server's
// list_feedback and set_feedback_status). Internal only: the sender is never told. Feedback without
// a row is open; marking it open again deletes the row.
export const feedbackReview = sqliteTable("feedback_review", {
  feedbackId: text("feedback_id")
    .primaryKey()
    .references(() => feedback.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["open", "addressed", "wont_fix"] }).notNull(),
  note: text("note"),
  operatorId: text("operator_id").references(() => user.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// The Slack message each piece of feedback was posted as, when the RelayRunner Ops bot posted it
// (src/operator/slack-feedback.ts), so a ✅ on that message can mark the feedback addressed and
// set_feedback_status can add or take back the bot's ✅. Feedback posted through the webhook has none.
export const feedbackSlackMessage = sqliteTable(
  "feedback_slack_message",
  {
    feedbackId: text("feedback_id")
      .primaryKey()
      .references(() => feedback.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    ts: text("ts").notNull(),
  },
  (table) => [uniqueIndex("feedback_slack_message_ts_idx").on(table.channel, table.ts)],
);

// Webhook subscriptions to the operator MCP server's events (MCP Events extension, webhook mode;
// src/operator/event-webhooks.ts). The id is derived from (operator, url, name, arguments), so
// subscribing again refreshes the same row. The signing secret is sealed like provider tokens.
// Rows past refresh_before are ignored and swept.
export const opsEventSubscription = sqliteTable(
  "ops_event_subscription",
  {
    id: text("id").primaryKey(),
    operatorId: text("operator_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Canonical JSON of the subscription's arguments.
    arguments: text("arguments").notNull(),
    url: text("url").notNull(),
    // The client's whsec_ signing secret, sealed (sealToken, bound to the operator and the id).
    secret: text("secret").notNull(),
    // The feedback-events cursor delivered through: every event up to it was acknowledged by the
    // endpoint or given up on.
    cursor: text("cursor").notNull(),
    refreshBefore: integer("refresh_before", { mode: "timestamp_ms" }).notNull(),
    // When the endpoint echoed the verification challenge.
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    lastDeliveryAt: integer("last_delivery_at", { mode: "timestamp_ms" }),
    // A category (connection_refused, timeout, http_4xx, http_5xx), never the endpoint's answer.
    lastError: text("last_error"),
    // Set when delivery gave up retrying and paused; the client's next refresh resumes it.
    failedSince: integer("failed_since", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("ops_event_subscription_name_idx").on(table.name, table.refreshBefore),
    index("ops_event_subscription_operator_idx").on(table.operatorId, table.url),
  ],
);

/** The daily price check's last run per provider's price page (apps/api/src/providers/prices/price-check.ts). */
/**
 * How RelayRunner reaches a provider's compute (src/providers/compute/): the key it issued
 * RelayRunner's partner account, sealed like provider tokens, and for a provider that implements the
 * Provider API its base URL. Set in the provider's console.
 */
export const providerApi = sqliteTable("provider_api", {
  provider: text("provider").primaryKey(),
  /** Where a Provider API provider is called. Null for one whose own adapter knows its API. */
  baseUrl: text("base_url"),
  /** The key, sealed (src/providers/connections/provider-tokens.ts); null until one is saved. */
  apiKey: text("api_key"),
  /** Its last four characters, to show which key is saved. */
  keyHint: text("key_hint"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  updatedBy: text("updated_by"),
});

/**
 * One runner RelayRunner asked a Provider API provider for (POST /runners), by its request_id: what
 * was asked, what the provider answered, and where the runner is now. Updated as it goes. A start
 * that got no answer still leaves its request here, since the provider may have started (and
 * billed) a machine for it.
 */
export const runnerRequest = sqliteTable(
  "runner_request",
  {
    requestId: text("request_id").primaryKey(),
    provider: text("provider").notNull(),
    workspaceId: text("workspace_id").notNull(),
    repositoryId: integer("repository_id").notNull(),
    repo: text("repo").notNull(),
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    /** The label the job runs on, and the one-job runner registered for it. */
    label: text("label").notNull(),
    githubRunnerId: integer("github_runner_id"),
    /** The job GitHub queued on the label, once its webhook names it. */
    jobId: integer("job_id"),
    cpus: integer("cpus").notNull(),
    memoryGb: integer("memory_gb").notNull(),
    maxRuntimeSeconds: integer("max_runtime_seconds").notNull(),
    customer: text("customer").notNull(),
    /**
     * requested: sent, no answer yet. accepted: 202. refused: any other answer, or none in time.
     * online: GitHub handed the runner its job. ended: the job finished. cancelled: we cancelled it.
     */
    state: text("state", {
      enum: ["requested", "accepted", "refused", "online", "ended", "cancelled"],
    }).notNull(),
    /** Why it was refused (full, cannot_serve, payment_required, unauthorized, no_answer, failed). */
    refusal: text("refusal"),
    /** not_needed: no job queued on the label in time; a later job gets a runner of its own. */
    cancelReason: text("cancel_reason", {
      enum: ["not_online", "not_needed", "job_cancelled", "job_taken"],
    }),
    /** When the provider confirmed the cancel (200 or 404). */
    cancelledAt: integer("cancelled_at", { mode: "timestamp_ms" }),
    /** The provider's last usage read, as it answered. */
    usage: text("usage", { mode: "json" }).$type<Record<string, unknown>>(),
    requestedAt: integer("requested_at", { mode: "timestamp_ms" }).notNull(),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
    onlineAt: integer("online_at", { mode: "timestamp_ms" }),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("runner_request_workspace_idx").on(table.workspaceId, table.requestedAt),
    index("runner_request_provider_idx").on(table.provider, table.requestedAt),
    index("runner_request_label_idx").on(table.label),
  ],
);

/**
 * A price a provider listed in its version 2 price file, as RelayRunner read it when it priced a
 * lease. Never edited: a changed price in the file is a new listed price here, so a lease keeps the
 * price it was requested at. `id` is a hash of the provider and the price as written, so a price
 * read again is the same one, and every lease at it points at it.
 */
export const providerListedPrice = sqliteTable(
  "provider_listed_price",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    /** Which machine (or other item) it prices, such as linux-x64-4cpu-16gib (priceKey). */
    priceKey: text("price_key").notNull(),
    /** What it prices: machine today; cpu, memory, storage and the like later. */
    item: text("item").notNull(),
    basis: text("basis").notNull(),
    unit: text("unit").notNull(),
    /** USD for one `unit`, the decimal string as the file wrote it. */
    priceUsd: text("price_usd").notNull(),
    minimumSeconds: integer("minimum_seconds").notNull(),
    incrementSeconds: integer("increment_seconds").notNull(),
    /** Its tier, such as flex, or null for the standard machine of its shape. */
    tier: text("tier"),
    /** The day it takes effect, or null for an undated price. */
    from: text("effective_from"),
    /** The price exactly as the file wrote it, shape and any fields RelayRunner doesn't read yet included. */
    entry: text("entry", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    /** When RelayRunner first read it. */
    firstReadAt: integer("first_read_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * When the daily check last read it in the provider's price file, or null when only a lease
     * pick has read it. It is in force while this is the provider's price_check.prices_read_at.
     */
    lastReadAt: integer("last_read_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("provider_listed_price_key_idx").on(table.provider, table.priceKey),
    index("provider_listed_price_read_idx").on(table.provider, table.lastReadAt),
  ],
);

/**
 * The listed prices a lease is priced at, one per item, linked when RelayRunner asks the provider for
 * it. A new priced item is a new link here, not a new column on runner_request.
 */
export const leasePrice = sqliteTable(
  "lease_price",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => runnerRequest.requestId, { onDelete: "cascade" }),
    item: text("item").notNull(),
    listedPriceId: text("listed_price_id")
      .notNull()
      .references(() => providerListedPrice.id),
  },
  (table) => [primaryKey({ columns: [table.requestId, table.item] })],
);

export const priceCheck = sqliteTable("price_check", {
  provider: text("provider").primaryKey(),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
  /** Why the last check couldn't read the page; null when it could. */
  error: text("error"),
  /**
   * When the check last read a version 2 price file's prices into provider_listed_price, or null
   * when the provider's last read file had none (a version 1 file, a page, or no file). A failed
   * read leaves it as it was, so the prices last read stay in force.
   */
  pricesReadAt: integer("prices_read_at", { mode: "timestamp_ms" }),
  /**
   * Whose file prices_read_at read: `provider` for the provider's own version 2 file, `catalog` for
   * our copy of it (providers/catalog/<id>/prices.json), which the check stores for a provider that
   * publishes none. Null when prices_read_at is.
   */
  pricesSource: text("prices_source").$type<PriceFileSource>(),
  /**
   * The Provider API facts (`api` block) of the version 2 price file last read, or null when it had
   * none. Kept like prices_read_at: a failed read leaves it as it was.
   */
  api: text("api", { mode: "json" }).$type<PriceFileApi>(),
  /**
   * The newest read held for an operator because a price moved more than 2x against the one in
   * force: when it was read, the listed prices it held, and its `api` block. The prices last read
   * stay in force until an operator approves it in Admin › Prices; a read that passes clears it.
   */
  held: text("held", { mode: "json" }).$type<HeldRead>(),
});

/** A price file read the 2x guard held (price_check.held). */
export interface HeldRead {
  /** Epoch ms of the read. */
  at: number;
  /** The provider_listed_price ids it listed. */
  ids: string[];
  api: PriceFileApi | null;
  /** Whose file it was; absent on reads held before our copies were stored (the provider's). */
  source?: PriceFileSource;
}

/**
 * A price the daily check found that differs from the one jobs are priced at. It prices nothing:
 * a held read's finding is approved into force (listed_price_id), any other is fixed in our copy by
 * a pull request or dismissed, and a dismissed one stays so the check doesn't raise it again.
 */
export const priceFinding = sqliteTable("price_finding", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  rate: text("rate").notNull(),
  usd: real("usd").notNull(),
  from: text("effective_from").notNull(),
  source: text("source").notNull(),
  foundAt: integer("found_at", { mode: "timestamp_ms" }).notNull(),
  dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
  /**
   * For a price in a version 2 file's read held by the 2x guard: the listed price that moved, whose
   * key is `rate`. Approving it puts the held read in force (price_check.held); null for a book
   * price.
   */
  listedPriceId: text("listed_price_id"),
});

/**
 * GitHub's actions/runner releases, refreshed hourly (src/machines/runner-releases.ts), so the dashboard can
 * say when a machine's runner is behind and how long until GitHub stops sending it jobs.
 */
export const runnerRelease = sqliteTable("runner_release", {
  version: text("version").primaryKey(),
  publishedAt: integer("published_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Providers as operators saved them in the admin (apps/api/src/providers/routes/admin-providers.ts), on top of
 * the code list in @relayrunner/providers (see its catalog.ts). A row for a provider in code
 * replaces its text and links; a row with a new id adds a provider, matched by its label prefixes.
 * Deleting a row puts a provider in code back as it was, or removes an added one.
 */
export const provider = sqliteTable("provider", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  summary: text("summary").notNull(),
  labels: text("labels").notNull(),
  /** JSON array of lowercase label prefixes; ignored for providers in code. */
  prefixes: text("prefixes", { mode: "json" }).$type<string[]>().notNull(),
  example: text("example"),
  setup: text("setup"),
  dashboardUrl: text("dashboard_url"),
  docsUrl: text("docs_url"),
  /** An https image for an added provider's mark; providers in code have their own. */
  logoUrl: text("logo_url"),
  /** An https price file the provider publishes (price-file.ts in @relayrunner/providers). */
  priceUrl: text("price_url"),
  /** live | hidden | off (ProviderStatus in @relayrunner/providers/catalog). */
  status: text("status").$type<ProviderStatus>().notNull().default("live"),
  /** Listed first on the Providers page. Null keeps the code's choice. */
  featured: integer("featured", { mode: "boolean" }),
  // Compliance, from the provider console's Listing page. Null where the provider hasn't said.
  dataPolicyUrl: text("data_policy_url"),
  privacyPolicyUrl: text("privacy_policy_url"),
  termsUrl: text("terms_url"),
  /** yes | no (ZeroDataRetention in @relayrunner/providers/catalog). */
  zeroDataRetention: text("zero_data_retention").$type<ZeroDataRetention>(),
  /** type_2 | type_1 | in_progress | none (Soc2Status in @relayrunner/providers/catalog). */
  soc2: text("soc2").$type<Soc2Status>(),
  /** us | eu | other (ProviderRegion in @relayrunner/providers/catalog). */
  region: text("region").$type<ProviderRegion>(),
  /** The region in the provider's words, when region is other. */
  regionOther: text("region_other"),
  /** Free text, one subprocessor per line. */
  subprocessors: text("subprocessors"),
  /** The month the provider started operating, as YYYY-MM. */
  operatingSince: text("operating_since"),
  /** verified | community (ProviderTrust), set by operators only. Null shows neither. */
  trust: text("trust").$type<ProviderTrust>(),
  // Whether each method to use the provider (UsageMethod in @relayrunner/providers/catalog) is on, as
  // an operator set it. Null keeps the code's choice; a method code hasn't built stays off whatever.
  subscriptionMethodEnabled: integer("subscription_method_enabled", { mode: "boolean" }),
  byokMethodEnabled: integer("byok_method_enabled", { mode: "boolean" }),
  balanceMethodEnabled: integer("balance_method_enabled", { mode: "boolean" }),
  updatedBy: text("updated_by").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
});

// The workspace that speaks for a provider: its own GitHub organization's. An operator links them
// in Admin › Providers; that workspace's owners and admins then edit the provider's listing and
// price file on its Provider page, and get told when the file can't be read.
export const providerWorkspace = sqliteTable("provider_workspace", {
  provider: text("provider").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .unique()
    .references(() => workspace.id, { onDelete: "cascade" }),
  linkedBy: text("linked_by").notNull(),
  linkedAt: integer("linked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Emails a person turned off, one row per type (src/notifications.ts lists the types). No row
// means the email is on. Emails that keep an account safe, like a machine taken over, always send.
export const notificationSetting = sqliteTable(
  "notification_setting",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.userId, table.type] })],
);

// One workspace's choice for an email about a workspace (the weekly digest, integration problems),
// which wins over the person's notificationSetting for that type. No row follows that setting.
export const notificationWorkspaceSetting = sqliteTable(
  "notification_workspace_setting",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.userId, table.workspaceId, table.type] })],
);

// The address a person picked for one workspace's emails (src/notification-emails.ts). No row sends
// them to their account's address, and so does a row until `confirmedAt`: a link sent to the
// address sets it.
export const notificationEmail = sqliteTable(
  "notification_email",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.workspaceId] }),
    index("notification_email_workspace_idx").on(table.workspaceId),
  ],
);

// The confirmation links sent in the last day, which also caps how many go out. `id` is the hash of
// the link's token.
export const notificationEmailLink = sqliteTable("notification_email_link", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

// Where a workspace posts its alerts besides email (src/alerts/chat-channels.ts): a Telegram chat, or
// a Slack or Discord channel. Its owners and admins add it on Settings › Notifications.
export const chatChannel = sqliteTable(
  "chat_channel",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CHAT_KINDS }).notNull(),
    // "v<key version>.<iv>.<ciphertext>" of a JSON ChatTarget: the webhook URL, or the bot's token
    // and the chat.
    target: text("target").notNull(),
    // What the dashboard shows of it: the Telegram chat's name (or its ID), or the webhook URL's last four characters.
    hint: text("hint").notNull(),
    alerts: text("alerts", { mode: "json" }).$type<ChatAlert[]>().notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    lastSentAt: integer("last_sent_at", { mode: "timestamp_ms" }),
    // Why the last message didn't arrive, since when none has, and when it paused over that.
    error: text("error"),
    failingSince: integer("failing_since", { mode: "timestamp_ms" }),
    pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [index("chat_channel_workspace_idx").on(table.workspaceId)],
);

// The failed jobs each chat was sent (src/alerts/failed-job-claims.ts), for as long as they could be
// found again.
export const chatFailedJob = sqliteTable(
  "chat_failed_job",
  {
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannel.id, { onDelete: "cascade" }),
    // GitHub's job id.
    jobId: integer("job_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.channelId, table.jobId] })],
);

// A third-party runner provider account a workspace connected for real usage and billing
// (src/providers/connections/billing): the read-only API token its owner or an admin pasted, encrypted with
// PROVIDER_TOKEN_KEY (src/providers/connections/provider-tokens.ts). The token is never sent back; the dashboard sees
// only its last four characters. The hourly cron syncs each connection (src/providers/connections/provider-sync.ts).
export const providerConnection = sqliteTable(
  "provider_connection",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // A BILLING_PROVIDER_IDS id from @relayrunner/providers, such as "depot".
    provider: text("provider").notNull(),
    // "v<key version>.<iv>.<ciphertext>", base64url. Bound to this workspace and provider.
    token: text("token").notNull(),
    tokenHint: text("token_hint").notNull(),
    // Provider-specific settings, such as Namespace's region. JSON object.
    options: text("options", { mode: "json" }).$type<Record<string, string>>().notNull(),
    // The account the token belongs to, as the provider names it, when it says.
    accountName: text("account_name"),
    // The plan the account is on, as the provider names it (Groundbox's "free"), when it says: read
    // on connect and kept up to date by the account reads that return it. The Overview counts the
    // plan's included minutes (src/reports/included-minutes.ts).
    plan: text("plan"),
    connectedBy: text("connected_by").references(() => user.id, { onDelete: "set null" }),
    // The end of the window the last successful sync read, so the next starts there.
    syncedThrough: integer("synced_through", { mode: "timestamp_ms" }),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    // Why the last sync failed: "token_rejected" or "error". Null after a successful one.
    failure: text("failure"),
    error: text("error"),
    failedAt: integer("failed_at", { mode: "timestamp_ms" }),
    // `createdAt` is when the token was saved: replacing the token sets it again.
    ...timestamps,
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.provider] })],
);

// A workspace's own Modal account, for running jobs in Modal sandboxes (src/routing/modal-runner.ts,
// behind the `provider-modal` flag). One per workspace. The token secret goes in encrypted
// (src/providers/connections/provider-tokens.ts) and never comes back out.
export const modalConnection = sqliteTable("modal_connection", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  // Modal token ids aren't secret; they name the token in Modal's dashboard.
  tokenId: text("token_id").notNull(),
  // "v<key version>.<iv>.<ciphertext>", base64url. Bound to this workspace and "modal".
  tokenSecret: text("token_secret").notNull(),
  // A Modal environment other than the account's default.
  environment: text("environment"),
  // The image jobs start from: a Modal Image name or id (`im-…`) in the account, or a registry
  // tag. Null: GitHub's runner image. Either way the launcher adds the runner setup on top
  // (packages/modal-launcher/src/runner-image.ts).
  image: text("image"),
  // Where `image` points: "modal" (an Image in the account, `name`, `name:tag` or `im-…`) or
  // "registry". Null: read from the text, so a `/` or `:` means a registry tag.
  imageSource: text("image_source", { enum: ["modal", "registry"] }),
  // The most sandboxes the workspace's jobs may run at once.
  maxSandboxes: integer("max_sandboxes").notNull(),
  connectedBy: text("connected_by").references(() => user.id, { onDelete: "set null" }),
  ...timestamps,
});

// One job a connected provider ran, as its API reports it, keyed by GitHub's job id so it lines up
// with job_timing. Replaced on every sync that sees the job again, and purged after 90 days.
export const providerJobUsage = sqliteTable(
  "provider_job_usage",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // GitHub's job id, as text: providers send it as a string or a 64-bit number.
    jobId: text("job_id").notNull(),
    runId: text("run_id"),
    repository: text("repository"),
    jobName: text("job_name"),
    runnerLabel: text("runner_label"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    // What the provider bills for the job, in seconds, and the wait before it started.
    billableSeconds: real("billable_seconds"),
    queueSeconds: real("queue_seconds"),
    // USD the provider says the job cost. Null when it only reports time.
    costUsd: real("cost_usd"),
    syncedAt: integer("synced_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.provider, table.jobId] }),
    // One workspace's jobs over a time range.
    index("provider_job_usage_workspace_idx").on(table.workspaceId, table.finishedAt),
    // The retention purge, across all workspaces.
    index("provider_job_usage_finished_idx").on(table.finishedAt),
  ],
);

// A connected provider's own daily totals, for providers that report usage per day rather than (or
// as well as) per job. `unit` says what `quantity` counts, such as "unit_minutes" for Namespace.
// A provider that reports only a month's total (Ubicloud) keeps it as one MONTH_TOTAL_UNIT row on
// the month's first day. Replaced on every sync that reads the day, and purged after 90 days.
export const providerDailyUsage = sqliteTable(
  "provider_daily_usage",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // UTC midnight.
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    unit: text("unit").notNull(),
    quantity: real("quantity").notNull(),
    // USD, when the provider reports it.
    costUsd: real("cost_usd"),
    syncedAt: integer("synced_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.provider, table.day, table.unit] }),
    // The retention purge, across all workspaces.
    index("provider_daily_usage_day_idx").on(table.day),
  ],
);

// The size behind a runner label that doesn't say it, as a connected provider reports it: each
// Namespace runner profile (`namespace-profile-<tag>`, lowercase) with its platform and shape.
// Spend limits, job cost and the reports price those jobs from it (loadWorkspacePriceBook in
// src/providers/prices/prices.ts). Replaced on every sync that reads them.
export const providerRunnerShape = sqliteTable(
  "provider_runner_shape",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    platform: text("platform").$type<NamespaceShape["platform"]>().notNull(),
    vcpus: real("vcpus").notNull(),
    memoryGb: real("memory_gb").notNull(),
    syncedAt: integer("synced_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.provider, table.label] })],
);

/**
 * The day of the month a connected provider says its billing month starts on, as the last sync that
 * said read it. It goes with the connection (src/providers/minutes/reset-days.ts).
 */
export const providerReportedDay = sqliteTable(
  "provider_reported_day",
  {
    workspaceId: text("workspace_id").notNull(),
    provider: text("provider").notNull(),
    day: integer("day").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.provider] }),
    foreignKey({
      columns: [table.workspaceId, table.provider],
      foreignColumns: [providerConnection.workspaceId, providerConnection.provider],
    }).onDelete("cascade"),
  ],
);

// Where a workspace sends its CI traces (Settings → Telemetry, src/telemetry): each finished run
// and job as OpenTelemetry spans, POSTed to `endpoint` as OTLP/HTTP JSON. The header values (API
// keys) are one JSON object, encrypted like provider tokens (src/providers/connections/provider-tokens.ts) and never sent
// back; the dashboard sees each header's name and last four characters. One per workspace.
// How a telemetry export or log bucket is doing, and which jobs' logs it takes. Both tables have
// these, so src/telemetry/otlp.ts records sends the same way for either.
export const exportStatus = () => ({
  lastSentAt: integer("last_sent_at", { mode: "timestamp_ms" }),
  // The latest refusal or network error, when the current run of failures began, and when the
  // latest one happened. Cleared by the next successful send. A day without tries starts a new
  // run. Past FAILING_DAYS of nothing but failures the export pauses and sets pausedAt, until its
  // settings are saved again.
  error: text("error"),
  failingSince: integer("failing_since", { mode: "timestamp_ms" }),
  failedAt: integer("failed_at", { mode: "timestamp_ms" }),
  pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
  // Which finished jobs' logs go out (src/telemetry/logs.ts): none, failed ones, or all.
  logs: text("logs", { enum: JOB_LOG_CHOICES }).notNull().default("off"),
  // Why the latest job's log wasn't sent, such as GitHub no longer having it, and when.
  logsSkipped: text("logs_skipped"),
  logsSkippedAt: integer("logs_skipped_at", { mode: "timestamp_ms" }),
});

/**
 * What the dashboard may show of a saved telemetry header: its last four characters, and its whole
 * `value` only when someone saved it as not secret.
 */
export type HeaderHint = { name: string; hint: string; value?: string };

export const telemetryExport = sqliteTable("telemetry_export", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  // The OTLP base URL, such as https://api.honeycomb.io. Traces go to `${endpoint}/v1/traces`,
  // logs to `${endpoint}/v1/logs`.
  endpoint: text("endpoint").notNull(),
  // "v<key version>.<iv>.<ciphertext>" of a JSON object of header name to value.
  headers: text("headers").notNull(),
  headerHints: text("header_hints", { mode: "json" }).$type<HeaderHint[]>().notNull(),
  // Headers that go only with job logs, kept the same way: each is added to `headers`, or replaces
  // the one with its name. Null when logs use `headers` as they are.
  logHeaders: text("log_headers"),
  logHeaderHints: text("log_header_hints", { mode: "json" }).$type<HeaderHint[]>(),
  // The resource's service.name.
  serviceName: text("service_name").notNull(),
  // Traces. Logs are exportStatus's `logs`; a pause stops both.
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  ...exportStatus(),
  ...timestamps,
});

// An S3-compatible bucket a workspace archives job logs to (Settings → Telemetry), one gzipped
// NDJSON object per job (src/telemetry/bucket.ts).
export const logBucket = sqliteTable("log_bucket", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  // The S3 API URL, such as https://<account>.r2.cloudflarestorage.com.
  endpoint: text("endpoint").notNull(),
  bucket: text("bucket").notNull(),
  // "auto" for R2 and Google Cloud Storage.
  region: text("region").notNull(),
  // Where in the bucket objects go, empty or ending in "/".
  prefix: text("prefix").notNull(),
  // "v<key version>.<iv>.<ciphertext>" of a JSON { accessKeyId, secretAccessKey }.
  credentials: text("credentials").notNull(),
  // The access key id's last four characters.
  keyHint: text("key_hint").notNull(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  ...exportStatus(),
  ...timestamps,
});
// AI model calls (src/ai): the switch for every workspace at once, and the defaults each workspace
// starts from. One row, id "global"; with no row, AI is off. Operators change it in Admin › AI.
export const aiSetting = sqliteTable("ai_setting", {
  id: text("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  // The AiFeature ids (src/ai/settings.ts) turned on anywhere. A workspace can narrow them.
  features: text("features", { mode: "json" }).$type<string[]>().notNull(),
  // Input plus output tokens a day, for one workspace (unless its own row says otherwise) and for
  // all of them together. Past either, calls stop until the next UTC day.
  workspaceDailyTokens: integer("workspace_daily_tokens").notNull(),
  dailyTokens: integer("daily_tokens").notNull(),
  updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Operator overrides for one workspace's AI, set in Admin › AI: a block, fewer features or another
// budget. A workspace can also turn AI off itself (workspace.ai_off_at); no row means allowed.
export const workspaceAiSetting = sqliteTable("workspace_ai_setting", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  // The features this workspace may use, within the global ones. Null means all of them.
  features: text("features", { mode: "json" }).$type<string[]>(),
  // Overrides ai_setting.workspace_daily_tokens for this workspace. Null uses the default.
  dailyTokens: integer("daily_tokens"),
  updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// AI calls per workspace, feature and UTC day: what the budgets count and Admin › AI shows.
// Purged after 90 days.
export const aiUsageDay = sqliteTable(
  "ai_usage_day",
  {
    day: integer("day", { mode: "timestamp_ms" }).notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    // Model calls made, answers served from ai_cache instead, calls refused by a budget or the
    // rate limit, and calls that failed.
    calls: integer("calls").notNull().default(0),
    cacheHits: integer("cache_hits").notNull().default(0),
    limited: integer("limited").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.workspaceId, table.feature] }),
    // One workspace's recent days, for its budget and the admin page.
    index("ai_usage_day_workspace_idx").on(table.workspaceId, table.day),
  ],
);

// Answers the model already gave, by a hash of the feature, its question version, the model and the
// input (src/ai/classify.ts), so the same question costs one call. Kept per workspace; expired rows
// are purged hourly.
export const aiCache = sqliteTable(
  "ai_cache",
  {
    key: text("key").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    // The model's answers object, as JSON.
    answers: text("answers").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("ai_cache_expires_idx").on(table.expiresAt),
    // Deleting a workspace's saved answers (deleteAiAnswers).
    index("ai_cache_workspace_idx").on(table.workspaceId),
  ],
);

// What a job does (lint, tests, a build...), as the AI model read it from the job's name, its
// workflow's and its runner labels (src/ai/job-type.ts). One row per workspace, repository,
// workflow and job; matrix legs share their job's row. Filled a few jobs at a time by the hourly
// signals task while AI is on for the workspace.
export const jobType = sqliteTable(
  "job_type",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    // The workflow's name, or "" when GitHub sent none.
    workflow: text("workflow").notNull(),
    // The job's name, without a matrix leg's "(…)".
    job: text("job").notNull(),
    // A JOB_TYPES id (@relayrunner/api-types).
    kind: text("kind").notNull(),
    confidence: real("confidence").notNull(),
    classifiedAt: integer("classified_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.repositoryId, table.workflow, table.job] }),
  ],
);

// A job type someone set themselves, which wins over the name rules and the model
// (src/ai/job-type-settings.ts). `repo` rows mirror the `job-types` map in the repo's
// relayrunner.yml, refreshed hourly; `dashboard` rows come from Performance › Job types. The
// repo file wins where both name a job.
export const jobTypeSetting = sqliteTable(
  "job_type_setting",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    repositoryId: integer("repository_id").notNull(),
    // "repo" or "dashboard".
    source: text("source").notNull(),
    // The workflow's stable name (stableWorkflowName), or "*" for a job of any workflow.
    workflow: text("workflow").notNull(),
    // The job's name without a matrix leg's "(…)". In repo rows it may hold `*` wildcards.
    job: text("job").notNull(),
    // A job type id.
    type: text("type").notNull(),
    setBy: text("set_by").references(() => user.id, { onDelete: "set null" }),
    setAt: integer("set_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.repositoryId, table.source, table.workflow, table.job],
    }),
  ],
);

// Something that keeps failing and that someone should hear about (src/operator/health-issues.ts):
// a cron task, an installation's queued task, a provider's usage syncs, or a workspace's broken
// integration. One row per thing, by `key`. It opens on a failure and clears on the next success;
// alerts go out when it passes its threshold, twice more over the next week while it stays open,
// and when it clears.
export const healthIssue = sqliteTable(
  "health_issue",
  {
    // What failed, e.g. "cron:syncRunnerReleases", "task:signals:<installation id>" or
    // "integration:app-suspended:<workspace id>".
    key: text("key").primaryKey(),
    // A HEALTH_ISSUE_KINDS id, such as "cron", "task" or "integration".
    kind: text("kind").notNull(),
    // The latest error, cut short, or what's wrong with an integration.
    error: text("error").notNull(),
    // Failures in a row since the last success, or, for a kind that waits to count as fixed
    // (fixedAfterMs), since it was last fixed.
    failures: integer("failures").notNull(),
    firstFailedAt: integer("first_failed_at", { mode: "timestamp_ms" }).notNull(),
    // Set by the first success after failures; the row is deleted once that's been told.
    clearedAt: integer("cleared_at", { mode: "timestamp_ms" }),
    // How many times this run of failures was told, and when last. Null until it passed its
    // threshold.
    alerts: integer("alerts").notNull().default(0),
    alertedAt: integer("alerted_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("health_issue_kind_idx").on(table.kind)],
);

// A provider evaluation (src/reports/evaluations.ts): one workflow dispatched on its repo's default branch
// and re-run until it has `runs` attempts, every relay job in it answered with `label` instead of
// the workspace's runner order. Keyed for the pick by (repository_id, run_id); run_id is null
// between inserting the row and GitHub's dispatch answer. Gone with the workspace.
export const evaluation = sqliteTable(
  "evaluation",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    repositoryId: integer("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    // The workflow's file, such as .github/workflows/ci.yml, and its name when it last ran.
    workflowPath: text("workflow_path").notNull(),
    workflowName: text("workflow_name"),
    // The hosted provider being evaluated, the size asked for in vCPUs, and the label that gets it.
    provider: text("provider").notNull(),
    vcpus: integer("vcpus").notNull(),
    label: text("label").notNull(),
    // The branch it runs on: the default branch, dispatched there, or a branch the CLI pushed.
    ref: text("ref").notNull(),
    // On a pushed branch: the commit the CLI pushed, whose push run becomes attempt 1 instead of a
    // dispatch. Null for a dispatched evaluation.
    headSha: text("head_sha"),
    // How many attempts to run, one after another.
    runs: integer("runs").notNull(),
    runId: integer("run_id"),
    // The attempt running now: 1 once dispatched, raised before each re-run, so a redelivered
    // `completed` for an earlier attempt can't start a second re-run.
    attempt: integer("attempt").notNull().default(1),
    // dispatching: row written, waiting on GitHub's answer. waiting: the workflow has no
    // workflow_dispatch trigger yet (`error` no_dispatch); the next push to `ref` that runs it
    // dispatches again. With `headSha`, waiting is for the push run of that commit instead.
    // running: attempts going. done: every attempt finished. failed: an attempt
    // failed or GitHub refused (see `error`). cancelled: stopped from the dashboard.
    state: text("state", { enum: EVALUATION_STATES }).notNull(),
    error: text("error"),
    startedById: text("started_by_id").references(() => user.id, { onDelete: "set null" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("evaluation_run_idx").on(table.repositoryId, table.runId),
    index("evaluation_workspace_idx").on(table.workspaceId, table.createdAt),
  ],
);

// Stripe events the webhook (@relayrunner/billing, stored by src/stripe-event-store.ts) has received, one row per event id. Stripe
// delivers at least once and retries for days, so this is what makes handling an event happen once:
// a redelivery of a processed event is acknowledged and skipped. Only what identifies the event is
// kept; the payload stays in Stripe (Workbench › Events).
export const stripeEvent = sqliteTable(
  "stripe_event",
  {
    // evt_...
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    livemode: integer("livemode", { mode: "boolean" }).notNull(),
    // The id of the object the event is about (cus_..., cs_..., pi_...), when it has one.
    objectId: text("object_id"),
    // When Stripe created the event, and when it first reached us.
    stripeCreatedAt: integer("stripe_created_at", { mode: "timestamp_ms" }).notNull(),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
    // Set once a handler finished without throwing (or there was no handler for the type). Null
    // with an `error` means the last delivery failed and Stripe will retry it.
    processedAt: integer("processed_at", { mode: "timestamp_ms" }),
    error: text("error"),
  },
  (table) => [index("stripe_event_received_idx").on(table.receivedAt)],
);

// Every change an operator confirmed through the operator MCP server (apps/ops, routes/ops.ts), one
// row per action, saved before it's applied and read back by its audit_log tool. Previews aren't
// recorded.
export const opsAudit = sqliteTable(
  "ops_audit",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    operatorId: text("operator_id").references(() => user.id, { onDelete: "set null" }),
    // The tool's name (operator/ops-actions.ts) and its arguments as JSON.
    action: text("action").notNull(),
    args: text("args").notNull(),
    // What the preview said would change, kept so the log reads without the code.
    summary: text("summary").notNull(),
    // What the change replaced, as JSON, when the action replaces something.
    before: text("before", { mode: "json" }).$type<unknown>(),
    // "started" until the action ends. One that stays there was cut off or hit an error (saved in
    // `error`) that can come after the change, so it may have been applied. "failed" changed nothing.
    status: text("status", { enum: ["started", "applied", "failed"] })
      .notNull()
      .default("applied"),
    error: text("error"),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("ops_audit_at_idx").on(table.at)],
);

// A workspace whose routing an operator paused (operator/ops-actions.ts): while a row exists, the
// Router sends each job to its GitHub-hosted label, or fails the relay with why when it has none.
export const workspaceRoutingPause = sqliteTable("workspace_routing_pause", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  operatorId: text("operator_id").references(() => user.id, { onDelete: "set null" }),
  reason: text("reason"),
  pausedAt: integer("paused_at", { mode: "timestamp_ms" }).notNull(),
});

// An operator's relay limits for one workspace (routing/usage-limits.ts), in place of its plan's
// (workspace_plan). A null column means no limit for that window. Without a row the plan's limits
// apply.
export const workspaceUsageLimit = sqliteTable("workspace_usage_limit", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  relaysPerMinute: integer("relays_per_minute"),
  relaysPerDay: integer("relays_per_day"),
  // Jobs kept in full per UTC month (src/ingest/job-cap.ts); past it, only finished jobs are stored.
  jobsPerMonth: integer("jobs_per_month"),
  operatorId: text("operator_id").references(() => user.id, { onDelete: "set null" }),
  reason: text("reason"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// Daily snapshots of each workspace's usage meter, one row per UTC month (src/usage-meter.ts).
export const workspaceUsageMonth = sqliteTable(
  "workspace_usage_month",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // "YYYY-MM".
    month: text("month").notNull(),
    relays: integer("relays").notNull(),
    routedJobs: integer("routed_jobs").notNull(),
    storedJobs: integer("stored_jobs").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.month] })],
);

// The Stripe customer a workspace pays through and its subscription (src/billing.ts). Outlives the
// workspace_plan row, so a workspace that comes back to a paid plan keeps its customer.
export const workspaceBilling = sqliteTable("workspace_billing", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").notNull().unique(),
  stripeSubscriptionId: text("stripe_subscription_id"),
  // Stripe's subscription status, such as active, past_due or canceled.
  subscriptionStatus: text("subscription_status"),
  // When a subscription someone canceled stops; null while it renews.
  cancelsAt: integer("cancels_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// A workspace's auto top-up (src/auto-top-up.ts, docs/stripe.md): the card saved for it and when to
// charge it. One row per workspace, written when someone saves a card or changes the settings. A
// refill charges the card off-session when the spendable balance falls below the threshold.
export const autoTopUp = sqliteTable("auto_top_up", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  // Whole US dollars, in cents. A refill runs when the spendable balance is below the threshold.
  thresholdCents: integer("threshold_cents").notNull(),
  amountCents: integer("amount_cents").notNull(),
  // The saved card: a Stripe PaymentMethod on the workspace's customer. Null once it's removed.
  paymentMethodId: text("payment_method_id"),
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  cardExpMonth: integer("card_exp_month"),
  cardExpYear: integer("card_exp_year"),
  // Only one refill at a time. A refill sets all three when it takes the lock and clears them only
  // once its charge has a known outcome, and only if the attempt is still its own. A lock that
  // passes with an attempt still set means the outcome was never seen: the next check finds that
  // attempt's PaymentIntent on Stripe (metadata attempt_id) before anything is charged again.
  chargingUntil: integer("charging_until", { mode: "timestamp_ms" }),
  chargingAttemptId: text("charging_attempt_id"),
  chargingStartedAt: integer("charging_started_at", { mode: "timestamp_ms" }),
  // Why auto top-up turned itself off: the last refill was "declined" or "action_required" (the
  // bank asked to authenticate), or a balance payment was refunded or disputed ("reversed",
  // src/reversals.ts). Cleared when it's turned on again.
  failure: text("failure", { enum: ["declined", "action_required", "reversed"] }),
  failureMessage: text("failure_message"),
  failedAt: integer("failed_at", { mode: "timestamp_ms" }),
  updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// The plan a workspace is on (@relayrunner/billing plans.ts, src/workspace-plan.ts). A workspace
// with no row is on free. An operator sets it with the set_plan action; a Stripe subscription sets it
// with reason "stripe" (src/billing.ts).
export const workspacePlan = sqliteTable("workspace_plan", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id, { onDelete: "cascade" }),
  // A PlanId. An unknown id reads as free.
  plan: text("plan").notNull(),
  // When the plan ends: the end of a subscription's paid period, or of a trial an operator gave.
  // After it, the workspace is on free. Null means the plan doesn't end.
  endsAt: integer("ends_at", { mode: "timestamp_ms" }),
  operatorId: text("operator_id").references(() => user.id, { onDelete: "set null" }),
  reason: text("reason"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// Money a workspace put on its balance (src/balance.ts, docs/stripe.md): one row per credit, never
// updated or deleted. balanceMicros (src/balance.ts) works out the balance. workspaceId has no
// foreign key on purpose, so money already paid outlives an uninstalled or deleted workspace; an
// operator finds it again by githubAccountId or stripeCustomerId.
export const balanceCredit = sqliteTable(
  "balance_credit",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    // The GitHub account the workspace's installation was on when the credit was written, to find
    // its credits after the workspace was deleted.
    githubAccountId: integer("github_account_id").notNull(),
    // Millionths of a US dollar, like provider_spend_month.usd_micros. Always above zero.
    amountMicros: integer("amount_micros").notNull(),
    // "stripe" for a top-up through Checkout, "auto_top_up" for a refill charged to the saved card.
    source: text("source").notNull(),
    // Makes writing a credit safe to repeat: the PaymentIntent id for Stripe.
    idempotencyKey: text("idempotency_key").notNull().unique(),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripeCustomerId: text("stripe_customer_id"),
    // Who started the top-up.
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("balance_credit_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
  ],
);

// Money a payment's refund or dispute took off a workspace's balance, or a won dispute put back
// (src/reversals.ts, docs/stripe.md): one row per refund, dispute or won dispute, never updated or
// deleted. Only payments that credited the balance get one; a plan's payments don't touch it.
// Like balance_credit, workspaceId has no foreign key, so it outlives a deleted workspace.
export const balanceAdjustment = sqliteTable(
  "balance_adjustment",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    githubAccountId: integer("github_account_id").notNull(),
    // Millionths of a US dollar, signed: below zero for a refund or dispute, above for a won dispute.
    amountMicros: integer("amount_micros").notNull(),
    reason: text("reason", { enum: ["refund", "dispute", "dispute_won"] }).notNull(),
    // The balance_credit the refunded or disputed payment wrote.
    creditId: text("credit_id").notNull(),
    // Makes writing one safe to repeat: the Refund's id, or `dispute:` / `dispute_won:` and the
    // Dispute's id.
    idempotencyKey: text("idempotency_key").notNull().unique(),
    stripeChargeId: text("stripe_charge_id").notNull(),
    // The Refund's or the Dispute's id.
    stripeObjectId: text("stripe_object_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("balance_adjustment_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
  ],
);

// What RelayRunner owes a partner provider for one runner lease (src/purchases.ts): one row per
// runner it asked for, keyed by its request, whether or not the runner took a job. Written by
// ProviderRunner once the provider reports the runner's usage as final, and never updated or
// deleted. The amount is the provider's billed seconds at the lease's listed price (lease_price). It's the supplier side of the
// lease; the receipt is the customer side, and only runners that took their job have one. Like
// receipt, workspaceId has no foreign key, so a purchase outlives a deleted workspace.
export const purchase = sqliteTable(
  "purchase",
  {
    requestId: text("request_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    githubAccountId: integer("github_account_id").notNull(),
    provider: text("provider").notNull(),
    // The listed price the lease is priced at (provider_listed_price.id); null for a purchase
    // written before listed prices were linked.
    listedPriceId: text("listed_price_id"),
    billedSeconds: integer("billed_seconds").notNull(),
    // The listed price a minute, rounded (the amount is exact).
    microsPerMinute: integer("micros_per_minute").notNull(),
    // Millionths of a US dollar: billed seconds at the listed price, exact and rounded half-up once. A runner the
    // provider billed nothing for has a row with 0, so a known zero never reads as a missing one.
    amountMicros: integer("amount_micros").notNull(),
    // The runner took its job, so the lease also has a receipt.
    tookJob: integer("took_job", { mode: "boolean" }).notNull(),
    // The provider's start and end, from its usage report.
    usageStartedAt: integer("usage_started_at", { mode: "timestamp_ms" }),
    usageEndedAt: integer("usage_ended_at", { mode: "timestamp_ms" }),
    acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }).notNull(),
    // Chosen once when the usage turned final, so a retried insert carries the same values.
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("purchase_provider_created_at_idx").on(table.provider, table.createdAt),
    index("purchase_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
  ],
);

// Money set aside on a workspace's balance for one partner runner lease (src/holds.ts), keyed by
// the lease's request. Placed before RelayRunner asks the provider, only when the spendable balance
// (the balance minus active holds) covers it, so two picks can't spend the same money. It ends
// settled when the lease's receipt is written, or released when the lease ends without a charge; a
// sweep releases any still active after a day. Like receipt, workspaceId has no foreign key.
export const balanceHold = sqliteTable(
  "balance_hold",
  {
    // The hold's own id, chosen when it's placed and never changed: `route:<label>:<ms>` for a
    // queue-time route's hold, the request id for a hold placed with its lease.
    holdId: text("hold_id").primaryKey(),
    // The lease the hold pays for, set once a request exists. Null for a route's hold until GitHub
    // queues its job. Settling and the receipt's cap look the hold up by this.
    requestId: text("request_id"),
    workspaceId: text("workspace_id").notNull(),
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    // Millionths of a US dollar: 60 minutes at the provider's highest sell price. Also the most
    // the lease's receipt can charge.
    amountMicros: integer("amount_micros").notNull(),
    // The machine's vCPUs, for the provider's limit (src/holds.ts). Null on holds from before it.
    vcpus: integer("vcpus"),
    state: text("state", { enum: ["active", "settled", "released"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("balance_hold_workspace_id_state_idx").on(table.workspaceId, table.state),
    index("balance_hold_state_created_at_idx").on(table.state, table.createdAt),
    index("balance_hold_request_id_idx").on(table.requestId),
  ],
);

// What a workspace paid for a partner runner that took its job (src/receipts.ts): one row per
// runner, keyed by its request, written by ProviderRunner once the provider reports the runner's
// usage as final, and never updated or deleted. The amount is the provider's billed seconds at the
// lease's listed price, sold (sellMicros), so a user pays from the same meter the provider invoices
// from. GitHub's job id and times are copied as evidence only and never set an amount. Like
// balance_credit, workspaceId has no foreign key, so a charge outlives a deleted workspace; an
// operator finds it again by githubAccountId.
export const receipt = sqliteTable(
  "receipt",
  {
    requestId: text("request_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    githubAccountId: integer("github_account_id").notNull(),
    provider: text("provider").notNull(),
    // The listed price the lease is priced at (provider_listed_price.id); null for a receipt
    // written before listed prices were linked.
    listedPriceId: text("listed_price_id"),
    billedSeconds: integer("billed_seconds").notNull(),
    // The listed price's sale price a minute, rounded (the amount is exact).
    microsPerMinute: integer("micros_per_minute").notNull(),
    // Millionths of a US dollar: billed seconds at the listed price, sold, exact and rounded half-up once.
    amountMicros: integer("amount_micros").notNull(),
    // What the usage priced at before the charge was capped at the lease's hold or quoted rate.
    // Null when no cap applied, so amount_micros is the uncapped price.
    preCapMicros: integer("pre_cap_micros"),
    // The provider's start and end, from its usage report.
    usageStartedAt: integer("usage_started_at", { mode: "timestamp_ms" }),
    usageEndedAt: integer("usage_ended_at", { mode: "timestamp_ms" }),
    // Evidence from GitHub's webhooks, when they named this runner.
    jobId: integer("job_id"),
    jobStartedAt: integer("job_started_at", { mode: "timestamp_ms" }),
    jobCompletedAt: integer("job_completed_at", { mode: "timestamp_ms" }),
    acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }).notNull(),
    // Chosen once when the usage turned final, so a retried insert carries the same values.
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    // Holds the amount too: the balance adds up all of a workspace's receipts (src/holds.ts).
    index("receipt_workspace_created_amount_idx").on(
      table.workspaceId,
      table.createdAt,
      table.amountMicros,
    ),
    index("receipt_github_account_id_idx").on(table.githubAccountId),
    // A job's cost reads its receipt by job (src/ingest/job-cost.ts).
    index("receipt_job_id_idx").on(table.jobId),
  ],
);
