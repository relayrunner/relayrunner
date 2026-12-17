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
import { and, eq } from "drizzle-orm";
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

/** Providers that link their account through their own sign-in here, besides a pasted token. */
export const signInProviders = (env: Env) => [
  ...(boatOAuthConfigured(env) ? (["boat"] as const) : []),
  ...(groundboxOAuthConfigured(env) ? (["groundbox"] as const) : []),
];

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
  // A sandbox provider has no GitHub App, and only a sandbox provider has a Modal account.
  const sandboxOnly = provider !== undefined && isSandboxProvider(provider);
  const hostedOnly = provider !== undefined && !sandboxOnly;
  const connection = schema.providerConnection;
  const [apps, orders, ran, connections, modal] = await Promise.all([
    sandboxOnly ? null : workspaceProviderApps(env, db, workspaceId),
    savedOrders(db, workspaceId),
    sandboxOnly ? [] : hostedLabelUse(db, workspaceId, now - RAN_DAYS * DAY_MS),
    sandboxOnly
      ? []
      : db
          .select({ provider: connection.provider, failure: connection.failure })
          .from(connection)
          .where(
            and(
              eq(connection.workspaceId, workspaceId),
              provider ? eq(connection.provider, provider) : undefined,
            ),
          ),
    hostedOnly ? false : hasModalConnection(db, workspaceId),
  ]);
  const signIn: string[] = signInProviders(env);
  const ranOn = new Set<string>(ran.map((use) => use.key));
  const workspaceSteps = orders.find((order) => order.repository === null)?.order.steps ?? [];

  const status = (key: DisconnectableKey): ProviderSetupStatus => {
    let app: boolean | null | undefined;
    let account: ProviderSetupStatus["account"];
    if (isSandboxProvider(key)) {
      account = modal ? "connected" : "none";
    } else {
      const installed = apps?.installed ?? null;
      // null: GitHub can't say, such as for a personal account.
      if (ranOn.has(key) || installed?.includes(key as HostedProviderId)) app = true;
      else app = installed ? false : null;
      if (isBillingProvider(key)) {
        const row = connections.find((c) => c.provider === key);
        account = !row ? "none" : row.failure === "token_rejected" ? "rejected" : "connected";
      }
    }
    const steps = workspaceSteps.flatMap((step, i) => (step.key === key ? [i + 1] : []));
    const repoOrders = orders.flatMap(({ repository, order }) =>
      repository && order.steps.some((step) => step.key === key) ? [repository] : [],
    );
    const todo: ProviderSetupStep[] = [];
    if (app === false) todo.push("install_app");
    if (account && account !== "connected") todo.push("connect_account");
    if (steps.length === 0 && repoOrders.length === 0) todo.push("add_step");
    return {
      provider: key,
      name: providerName(key),
      ...(app !== undefined && { app }),
      ...(account && { account }),
      ...(signIn.includes(key) && { signIn: true }),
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
        s.account === "connected" ||
        s.account === "rejected" ||
        s.steps.length > 0 ||
        s.repoOrders.length > 0,
    ),
  };
}
