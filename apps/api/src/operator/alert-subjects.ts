/**
 * What an operator health alert is about, in words: its health issue key holds ids (a workspace,
 * a machine, a GitHub installation), and this reads their names so Slack and the operator inbox
 * say "Acme: mac-mini (Jane's machine) is skipped" instead of "machine:<id>:<id> is skipped".
 * A key whose rows are gone, or that names nothing, keeps the key itself.
 */
import { eq, inArray, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { numbersIn, valuesOf } from "../db/values.ts";
import type { IntegrationId } from "./integration-issues.ts";

/** The workspace an alert is in, if any, and what its sentence calls the thing that broke. */
export type AlertSubject = { workspace?: { id: string; name: string }; name: string };

/** What each integration problem calls the integration (src/operator/integration-issues.ts). */
const INTEGRATIONS: Record<IntegrationId, (provider?: string) => string> = {
  "app-suspended": () => "The GitHub App",
  "provider-token": (provider) => `The ${provider ?? "provider"} API token`,
  "price-file": (provider) => `The ${provider ?? "provider"} price file`,
  "telemetry-paused": () => "The telemetry export",
  "log-bucket-paused": () => "The log archive",
  "chat-paused": () => "A chat for alerts",
  "github-minutes": () => "Reading GitHub minutes",
};

// Keys that name only a workspace.
const WORKSPACE_NAMES: Record<string, string> = {
  unroutable: "Jobs that couldn't route",
  "long-waits": "Jobs waiting for a runner",
  "usage-limit": "The relay limit",
};

// Keys that name a workspace and one of its runners.
const RUNNER_PREFIXES = new Set(["machine", "offline", "low-disk", "removed"]);

type Parsed =
  | { kind: "workspace"; workspaceId: string; name: string }
  | { kind: "installation"; installationId: number; name: string }
  | { kind: "machine"; workspaceId: string; machineId: string }
  | { kind: "plain"; name: string };

// The ids a key names and what to call it before names are read.
function parse(key: string, providerName: (id: string) => string): Parsed {
  const [prefix, first, second, third] = key.split(":");
  if (prefix === "cron" && first) return { kind: "plain", name: `The ${first} cron task` };
  if (prefix === "provider-sync" && first)
    return { kind: "plain", name: `Syncing usage from ${providerName(first)}` };
  if (prefix === "relays") return { kind: "plain", name: "Claiming relay jobs" };
  if (prefix && RUNNER_PREFIXES.has(prefix) && first && second)
    return { kind: "machine", workspaceId: first, machineId: second };
  if (prefix && first && WORKSPACE_NAMES[prefix])
    return { kind: "workspace", workspaceId: first, name: WORKSPACE_NAMES[prefix] };
  if (prefix === "provider-stalled" && first && second && third)
    return { kind: "workspace", workspaceId: first, name: `${third} on ${providerName(second)}` };
  if (prefix === "integration" && first && second && first in INTEGRATIONS)
    return {
      kind: "workspace",
      workspaceId: second,
      name: INTEGRATIONS[first as IntegrationId](third ? providerName(third) : undefined),
    };
  if (prefix === "lost" && first === "weekly-digest" && second)
    return { kind: "workspace", workspaceId: second, name: "The weekly digest email" };
  if (prefix === "lost" && first === "run-history" && Number(second))
    return {
      kind: "installation",
      installationId: Number(second),
      name: "The 14-day run history import",
    };
  // Its workspace is gone already, so there's no name to read.
  if (prefix === "lost" && first === "forget-installation" && second)
    return { kind: "plain", name: `Deleting the data of uninstalled installation ${second}` };
  if (prefix === "task" && first && Number(second))
    return { kind: "installation", installationId: Number(second), name: `The ${first} task` };
  return { kind: "plain", name: key };
}

/**
 * Each alert's subject by its key, read in three queries at most. `providerName` turns a provider
 * id in a key into its name.
 */
export async function alertSubjects(
  db: Db,
  alerts: { key: string }[],
  providerName: (id: string) => string,
): Promise<Map<string, AlertSubject>> {
  const parsed = new Map(alerts.map(({ key }) => [key, parse(key, providerName)]));
  const workspaceIds = new Set<string>();
  const installationIds = new Set<number>();
  const machineIds = new Set<string>();
  for (const p of parsed.values()) {
    if (p.kind === "workspace") workspaceIds.add(p.workspaceId);
    if (p.kind === "installation") installationIds.add(p.installationId);
    if (p.kind === "machine") {
      workspaceIds.add(p.workspaceId);
      machineIds.add(p.machineId);
    }
  }
  const w = schema.workspace;
  const m = schema.machine;
  const [workspaces, machines] = await Promise.all([
    workspaceIds.size || installationIds.size
      ? db
          .select({
            id: w.id,
            name: w.name,
            installationId: w.installationId,
            login: schema.githubInstallation.accountLogin,
          })
          .from(w)
          .leftJoin(schema.githubInstallation, eq(schema.githubInstallation.id, w.installationId))
          .where(
            or(
              workspaceIds.size ? inArray(w.id, valuesOf([...workspaceIds])) : undefined,
              installationIds.size
                ? inArray(w.installationId, numbersIn(JSON.stringify([...installationIds])))
                : undefined,
            ),
          )
      : [],
    machineIds.size
      ? db
          .select({ id: m.id, name: m.name, source: m.source, owner: schema.user.name })
          .from(m)
          .leftJoin(schema.user, eq(schema.user.id, m.userId))
          .where(inArray(m.id, valuesOf([...machineIds])))
      : [],
  ]);
  const byId = new Map(workspaces.map((row) => [row.id, row]));
  const byInstallation = new Map(workspaces.map((row) => [row.installationId, row]));
  const machineById = new Map(machines.map((row) => [row.id, row]));
  const subjects = new Map<string, AlertSubject>();
  for (const [key, p] of parsed) {
    if (p.kind === "plain") {
      subjects.set(key, { name: p.name });
    } else if (p.kind === "workspace") {
      const workspace = byId.get(p.workspaceId);
      subjects.set(key, workspace ? { workspace, name: p.name } : { name: key });
    } else if (p.kind === "installation") {
      const workspace = byInstallation.get(p.installationId);
      // The GitHub account says which install it is when the workspace is named otherwise.
      const account =
        workspace?.login && workspace.login !== workspace.name ? ` for ${workspace.login}` : "";
      subjects.set(key, workspace ? { workspace, name: `${p.name}${account}` } : { name: key });
    } else {
      const workspace = byId.get(p.workspaceId);
      const machine = machineById.get(p.machineId);
      const whose =
        machine?.source === "github" || !machine?.owner
          ? "self-hosted runner"
          : `${machine.owner}'s machine`;
      subjects.set(
        key,
        workspace
          ? { workspace, name: machine ? `${machine.name} (${whose})` : "A deleted runner" }
          : { name: machine ? machine.name : key },
      );
    }
  }
  return subjects;
}
