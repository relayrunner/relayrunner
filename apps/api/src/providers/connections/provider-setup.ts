// How far a workspace has set up each runner cloud, for agents (GET /api/workspaces/:id/provider-setup
// and the MCP tools get_provider_setup and connect_provider). The dashboard's provider pages work
// the same out in the browser (apps/web/src/features/provider/setup.ts).
//
// Setting one up is three parts: its GitHub App on the org, the account link RelayRunner reads its
// billing and limits through (or, for a sandbox provider, starts runners in), and a step in the
// runner order. An agent can add the step itself (set_runner_order). The other two need a person in
// a browser, so each answer carries the dashboard page where they do it: secrets go straight from
// the person to the dashboard and never through the agent.
import type { ProviderSetup, ProviderSetupStatus, ProviderSetupStep } from "@relayrunner/api-types";
import {
  isBillingProvider,
  isSandboxProvider,
  type HostedProviderId,
  providerName,
} from "@relayrunner/providers";
import { type DisconnectableKey, isDisconnectable, RUNNER_KEYS } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { dashboardUrl } from "../../email.ts";
import type { Env } from "../../env.ts";
import { hostedLabelUse } from "../../reports/router-setup.ts";
import { DAY_MS } from "../../time.ts";
import { boatOAuthConfigured } from "./boat-oauth.ts";
import { savedOrders } from "./disconnect.ts";
import { groundboxOAuthConfigured } from "./groundbox-oauth.ts";
import { hasModalConnection } from "./modal-connection.ts";
import { workspaceProviderApps } from "./provider-apps.ts";

// Jobs there this recently mean its app is installed, where GitHub can't list the org's apps.
const RAN_DAYS = 30;

const CLOUDS = RUNNER_KEYS.filter(isDisconnectable);

/**
 * The dashboard page where `userId` finishes setting `provider` up in the workspace: its provider
 * page's Connection tab. `workspace` switches the dashboard to it first; `for` lets the page tell
 * whoever opened the link when it was made for someone else (MCP URL elicitation asks servers to
 * check the person who opens a link is the person it was made for).
 */
export function connectionUrl(env: Env, workspaceId: string, provider: string, userId: string) {
  const url = new URL(`${dashboardUrl(env)}/providers/${encodeURIComponent(provider)}`);
  url.search = new URLSearchParams({
    view: "connection",
    workspace: workspaceId,
    for: userId,
  }).toString();
  return url.href;
}

/**
 * Where `provider`, or each provider with any part set up, stands in the workspace. Unknown ids and
 * self-hosted or GitHub-hosted runners, which have nothing to connect, answer an empty list.
 */
export async function providerSetup(
  env: Env,
  db: Db,
  workspaceId: string,
  userId: string,
  provider?: string,
  now = Date.now(),
): Promise<ProviderSetup> {
  if (provider !== undefined && !isDisconnectable(provider)) return { providers: [] };
  const [apps, orders, ran, connections, modal] = await Promise.all([
    workspaceProviderApps(env, db, workspaceId),
    savedOrders(db, workspaceId),
    hostedLabelUse(db, workspaceId, now - RAN_DAYS * DAY_MS),
    db
      .select({
        provider: schema.providerConnection.provider,
        failure: schema.providerConnection.failure,
      })
      .from(schema.providerConnection)
      .where(eq(schema.providerConnection.workspaceId, workspaceId)),
    hasModalConnection(db, workspaceId),
  ]);
  const signIn = new Set<string>([
    ...(boatOAuthConfigured(env) ? ["boat"] : []),
    ...(groundboxOAuthConfigured(env) ? ["groundbox"] : []),
  ]);
  const ranOn = new Set<string>(ran.map((use) => use.key));
  const workspaceSteps = orders.find((order) => order.repository === null)?.order.steps ?? [];

  const status = (key: DisconnectableKey): ProviderSetupStatus => {
    const sandbox = isSandboxProvider(key);
    const app = sandbox
      ? undefined
      : ranOn.has(key) || apps.installed?.includes(key as HostedProviderId)
        ? true
        : apps.installed && false;
    const connection = connections.find((row) => row.provider === key);
    const account = sandbox
      ? modal
        ? "connected"
        : "none"
      : isBillingProvider(key)
        ? connection
          ? connection.failure === "token_rejected"
            ? "rejected"
            : "connected"
          : "none"
        : undefined;
    const steps = workspaceSteps.flatMap((step, i) => (step.key === key ? [i + 1] : []));
    const repoOrders = orders.flatMap(({ repository, order }) =>
      repository && order.steps.some((step) => step.key === key) ? [repository] : [],
    );
    const todo: ProviderSetupStep[] = [
      ...(app === false ? (["install_app"] as const) : []),
      ...(account && account !== "connected" ? (["connect_account"] as const) : []),
      ...(steps.length === 0 && repoOrders.length === 0 ? (["add_step"] as const) : []),
    ];
    return {
      provider: key,
      name: providerName(key),
      ...(app !== undefined && { app }),
      ...(account && { account }),
      ...(signIn.has(key) && { signIn: true }),
      steps,
      repoOrders,
      todo,
      url: connectionUrl(env, workspaceId, key, userId),
    };
  };

  if (provider !== undefined) return { providers: [status(provider as DisconnectableKey)] };
  return {
    providers: CLOUDS.map(status).filter(
      (s) =>
        s.app === true ||
        (s.account !== undefined && s.account !== "none") ||
        s.steps.length > 0 ||
        s.repoOrders.length > 0,
    ),
  };
}
