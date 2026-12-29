import { LEGAL_VERSIONS } from "@relayrunner/activity";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { eq, sql } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { listAppInstallations, mainAppJwt } from "../github/github-app.ts";
import { ensureWorkspace, upsertInstallation } from "../github/installations.ts";

/**
 * The user coding agents are on staging. It has no GitHub account, so it holds nobody's GitHub
 * token and isn't an operator.
 */
export const STAGING_AGENT = {
  id: "staging-agent",
  name: "Staging agent",
  email: "staging-agent@relayrunner.invalid",
};

/**
 * Makes the staging agent an admin of STAGING_AGENT_ORG's workspace and returns the workspace's
 * id, or null when the staging App isn't installed there.
 *
 * With no GitHub sign-in to confirm its membership, workspace requests are refused an hour after
 * this (requireCurrentMemberships), and the agent signs in again.
 */
async function prepareStagingAgent(env: Env, db: Db, org: string) {
  const workspaceId = (await findWorkspace(db, org)) ?? (await addWorkspace(env, db, org));
  if (!workspaceId) return null;
  const now = new Date();
  const fields = {
    installationsSyncedAt: now,
    termsVersion: LEGAL_VERSIONS.terms,
    privacyVersion: LEGAL_VERSIONS.privacy,
    legalAgreedAt: now,
    updatedAt: now,
  };
  await db
    .insert(schema.user)
    .values({ ...STAGING_AGENT, emailVerified: true, ...fields })
    .onConflictDoUpdate({ target: schema.user.id, set: fields });
  await db
    .insert(schema.workspaceMember)
    .values({ id: crypto.randomUUID(), workspaceId, userId: STAGING_AGENT.id, role: "admin" })
    .onConflictDoNothing();
  return workspaceId;
}

async function findWorkspace(db: Db, org: string) {
  const [row] = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(sql`lower(${schema.githubInstallation.accountLogin}) = ${org.toLowerCase()}`)
    .limit(1);
  return row?.id ?? null;
}

/** After staging:reset nothing is recorded until someone signs in, so ask GitHub as the App. */
async function addWorkspace(env: Env, db: Db, org: string) {
  const installations = await listAppInstallations(await mainAppJwt(env));
  const found = installations.find(
    ({ account }) => account?.login?.toLowerCase() === org.toLowerCase(),
  );
  if (!found?.account?.login) return null;
  const recorded = await upsertInstallation(db, {
    ...found,
    account: {
      id: found.account.id,
      login: found.account.login,
      type: found.target_type ?? "Organization",
    },
    repository_selection: found.repository_selection ?? "all",
  });
  return recorded && ensureWorkspace(db, recorded);
}

/**
 * Signs the caller in as the staging agent. Server-only: called through auth.api from
 * routes/staging.ts, which checks who's asking, and never routed over HTTP. It also refuses
 * wherever STAGING_AGENT_ORG is unset, which is everywhere but staging.
 */
export function stagingSignIn(env: Env) {
  return {
    id: "staging-sign-in",
    endpoints: {
      signInStagingAgent: createAuthEndpoint(
        "/staging/sign-in",
        { method: "POST", metadata: { SERVER_ONLY: true } },
        async (ctx) => {
          if (!env.STAGING_AGENT_ORG) throw new APIError("NOT_FOUND");
          const workspaceId = await prepareStagingAgent(
            env,
            createDb(env.DB),
            env.STAGING_AGENT_ORG,
          );
          if (!workspaceId) throw new APIError("NOT_FOUND", { message: "no_workspace" });
          const { internalAdapter } = ctx.context;
          const user = await internalAdapter.findUserById(STAGING_AGENT.id);
          if (!user) throw new APIError("INTERNAL_SERVER_ERROR");
          // `true` is Better Auth's "don't remember me": the session ends after a day.
          const session = await internalAdapter.createSession(user.id, true, {
            activeOrganizationId: workspaceId,
          });
          await setSessionCookie(ctx, { session, user }, true);
          return ctx.json({ user: { id: user.id, name: user.name }, workspaceId });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
