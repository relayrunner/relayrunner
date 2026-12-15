import { recordChange } from "../auth/changes.ts";
import { and, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { AGENT_READ_SCOPE, agentResourceUrls, pendingGrant } from "../auth/agent-auth.ts";
import { requireManager } from "../auth/roles.ts";
import { JWT_BEARER_GRANT, linkResources } from "../auth/workload-grant.ts";
import { approveDeviceCode, claimDeviceCode } from "../auth/device-codes.ts";
import { normalizeUserCode } from "../machines/machines.ts";
import type { AppEnv } from "../app.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { AppError } from "@relayrunner/errors";

const WorkspaceIds = z.array(z.string().min(1)).min(1).max(100);
const GrantBody = z.object({ workspaceIds: WorkspaceIds });
const DeviceApproveBody = z.object({
  userCode: z.string().min(1).max(64),
  workspaceIds: WorkspaceIds,
});
// Allow changes (`enabled`) and Ask before each change (`askFirst`), one or both.
const ChangesBody = z
  .object({ enabled: z.boolean().optional(), askFirst: z.boolean().optional() })
  .refine((body) => body.enabled !== undefined || body.askFirst !== undefined);
const PlatformBody = z.object({
  // The issuer's https URL, as the platform shows it.
  issuer: z
    .url({ protocol: /^https$/ })
    .max(512)
    .refine((value) => !/[?#]/.test(value), "No query or fragment"),
  name: z.string().trim().min(1).max(64).optional(),
  // Only these agents, by their id on the platform. All of the platform's agents when left out.
  agentIds: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
});

// The signed-in user's connected agents (MCP clients, agent-auth.ts). POST /grants is the
// workspace picker's step in agent sign-in, and GET /grants/pending what the consent page names. The list, Allow changes and disconnect are Settings →
// Agents in the active workspace: disconnecting takes this workspace out of the agent's grant, at once. When that
// was its last workspace, it also deletes the consent and revokes the client's refresh tokens.
export const agentRoutes = new Hono<AppEnv>()
  .post("/grants", requireUser, async (c) => {
    const session = c.var.session;
    if (!session) throw new AppError("UNAUTHENTICATED");
    const parsed = GrantBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const db = createDb(c.env.DB);
    const workspaceIds = await memberOfAll(db, c.var.user!.id, parsed.data.workspaceIds);
    const id = crypto.randomUUID();
    await db.batch([
      db.insert(schema.agentGrant).values({ id, userId: c.var.user!.id, sessionId: session.id }),
      grantWorkspaces(db, id, workspaceIds),
    ]);
    return c.json({ id }, 201);
  })
  // An agent signing in with the OAuth device grant (a CLI, auth.ts): /device shows its code and
  // the workspace picker, and approving writes the grant with a consent that names it, which its
  // tokens find (agent-auth.ts agentGrantClaim). It then shows in Settings → Agents like any other.
  // Signing in again with the same client replaces its grant. Deny is POST /api/machines/deny.
  .post("/device/approve", requireUser, async (c) => {
    const parsed = DeviceApproveBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const userId = c.var.user!.id;
    const userCode = normalizeUserCode(parsed.data.userCode);
    const db = createDb(c.env.DB);
    const [code, workspaceIds] = await Promise.all([
      claimDeviceCode(c, userCode, "agent"),
      memberOfAll(db, userId, parsed.data.workspaceIds),
    ]);
    const clientId = code.oauthClientId!;

    const mine = and(
      eq(schema.oauthConsent.clientId, clientId),
      eq(schema.oauthConsent.userId, userId),
    );
    const grantId = crypto.randomUUID();
    await db.batch([
      // The client's previous grant goes, consent and tokens included.
      db
        .delete(schema.agentGrant)
        .where(
          and(
            eq(schema.agentGrant.userId, userId),
            inArray(
              schema.agentGrant.id,
              db
                .select({ id: schema.oauthConsent.referenceId })
                .from(schema.oauthConsent)
                .where(mine),
            ),
          ),
        ),
      db.delete(schema.oauthConsent).where(mine),
      revokeRefreshTokens(db, userId, clientId),
      db.insert(schema.agentGrant).values({ id: grantId, userId }),
      grantWorkspaces(db, grantId, workspaceIds),
      insertConsent(db, {
        clientId,
        userId,
        grantId,
        scopes: code.scope?.split(" ").filter(Boolean) ?? [],
      }),
    ]);
    try {
      await approveDeviceCode(c, userCode);
    } catch (error) {
      await db.batch([
        db.delete(schema.oauthConsent).where(eq(schema.oauthConsent.referenceId, grantId)),
        db.delete(schema.agentGrant).where(eq(schema.agentGrant.id, grantId)),
      ]);
      throw error;
    }
    return c.json({ ok: true });
  })
  .get("/grants/pending", requireUser, async (c) => {
    const db = createDb(c.env.DB);
    const grantId = await pendingGrant(db, c.var.session?.id, c.var.user!.id);
    if (!grantId) throw new AppError("NOT_FOUND");
    const workspaces = await db
      .select({ id: schema.workspace.id, name: schema.workspace.name })
      .from(schema.agentGrantWorkspace)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.agentGrantWorkspace.workspaceId))
      .where(eq(schema.agentGrantWorkspace.grantId, grantId))
      .orderBy(schema.workspace.name);
    return c.json({ workspaces });
  })
  // Trust an agent platform (workload-grant.ts): its agents sign in without a person and act as
  // the owner or admin who added it, in this workspace. Adding the same issuer again in another
  // workspace adds that workspace to it. It lists below like any agent, with Allow changes and
  // disconnect; disconnecting it from its last workspace removes it.
  .post("/platforms", requireUser, requireWorkspace, requireManager, async (c) => {
    const parsed = PlatformBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const { issuer, agentIds } = parsed.data;
    const name = parsed.data.name ?? new URL(issuer).hostname;
    const { db, workspace } = c.var;
    const userId = c.var.user!.id;
    const [existing] = await db
      .select({ id: schema.agentIssuer.id, grantId: schema.agentIssuer.grantId })
      .from(schema.agentIssuer)
      .innerJoin(schema.agentGrant, eq(schema.agentGrant.id, schema.agentIssuer.grantId))
      .where(and(eq(schema.agentIssuer.issuer, issuer), eq(schema.agentGrant.userId, userId)))
      .limit(1);
    if (existing) {
      await grantWorkspaces(db, existing.grantId, [workspace.id]).onConflictDoNothing();
      return c.json({ id: existing.id, issuer });
    }
    const id = crypto.randomUUID();
    const grantId = crypto.randomUUID();
    const clientId = `wag_${crypto.randomUUID()}`;
    const now = new Date();
    await db.batch([
      db.insert(schema.agentGrant).values({ id: grantId, userId }),
      grantWorkspaces(db, grantId, [workspace.id]),
      db.insert(schema.oauthClient).values({
        id: crypto.randomUUID(),
        clientId,
        name,
        userId,
        redirectUris: [],
        grantTypes: [JWT_BEARER_GRANT],
        tokenEndpointAuthMethod: "none",
        scopes: [AGENT_READ_SCOPE],
        createdAt: now,
        updatedAt: now,
      }),
      insertConsent(db, { clientId, userId, grantId, scopes: [AGENT_READ_SCOPE] }),
      db.insert(schema.agentIssuer).values({
        id,
        grantId,
        clientId,
        issuer,
        agentIds: agentIds?.length ? agentIds : null,
      }),
      linkResources(db, clientId, agentResourceUrls(c.env, c.env.AGENTS_MCP_URL)),
    ]);
    await recordChange(c, workspace.id, {
      type: "settings.agent_platform",
      data: { client: name, issuer },
    });
    return c.json({ id, issuer }, 201);
  })
  .get("/", requireUser, requireWorkspace, async (c) => {
    const rows = await c.var.db
      .select({
        id: schema.oauthConsent.id,
        clientName: schema.oauthClient.name,
        clientUri: schema.oauthClient.uri,
        connectedAt: schema.oauthConsent.createdAt,
        canWrite: schema.agentGrantWorkspace.canWrite,
        askFirst: schema.agentGrantWorkspace.askFirst,
        // Set for a trusted agent platform: its issuer and the id its agents may send as aud_tenant.
        platform: { id: schema.agentIssuer.id, issuer: schema.agentIssuer.issuer },
      })
      .from(schema.oauthConsent)
      .innerJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthConsent.clientId))
      .innerJoin(
        schema.agentGrantWorkspace,
        and(
          eq(schema.agentGrantWorkspace.grantId, schema.oauthConsent.referenceId),
          eq(schema.agentGrantWorkspace.workspaceId, c.var.workspace.id),
        ),
      )
      .leftJoin(schema.agentIssuer, eq(schema.agentIssuer.grantId, schema.oauthConsent.referenceId))
      .where(eq(schema.oauthConsent.userId, c.var.user!.id))
      .orderBy(desc(schema.oauthConsent.createdAt));
    return c.json({ mcpUrl: c.env.AGENTS_MCP_URL, agents: rows });
  })
  // Allow changes: whether the agent may change settings in this workspace (agent-auth.ts
  // AGENT_WRITE_ROUTES). Anyone may allow their own agent: it can only change what they could
  // change in the dashboard, and the routes check that. Ask before each change: whether the agents
  // MCP server asks the person in the chat first (apps/agents confirmFirst), which an agent running
  // where nobody can answer, such as a cloud session, can't get past. Only the person sets either,
  // never the agent. Takes effect on its next request.
  .put("/:id/changes", requireUser, requireWorkspace, async (c) => {
    const parsed = ChangesBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const { enabled, askFirst } = parsed.data;
    const [consent] = await c.var.db
      .select({ grantId: schema.oauthConsent.referenceId, client: schema.oauthClient.name })
      .from(schema.oauthConsent)
      .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthConsent.clientId))
      .where(
        and(
          eq(schema.oauthConsent.id, c.req.param("id")),
          eq(schema.oauthConsent.userId, c.var.user!.id),
        ),
      )
      .limit(1);
    if (!consent?.grantId) throw new AppError("NOT_FOUND");
    const [updated] = await c.var.db
      .update(schema.agentGrantWorkspace)
      .set({ canWrite: enabled, askFirst })
      .where(
        and(
          eq(schema.agentGrantWorkspace.grantId, consent.grantId),
          eq(schema.agentGrantWorkspace.workspaceId, c.var.workspace.id),
        ),
      )
      .returning({
        canWrite: schema.agentGrantWorkspace.canWrite,
        askFirst: schema.agentGrantWorkspace.askFirst,
      });
    if (!updated) throw new AppError("NOT_FOUND");
    const client = consent.client || "An agent";
    if (enabled !== undefined) {
      await recordChange(c, c.var.workspace.id, {
        type: "settings.agent_writes",
        data: { client, enabled },
      });
    }
    if (askFirst !== undefined) {
      await recordChange(c, c.var.workspace.id, {
        type: "settings.agent_ask_first",
        data: { client, enabled: askFirst },
      });
    }
    return c.json(updated);
  })
  .delete("/:id", requireUser, requireWorkspace, async (c) => {
    const { db, workspace } = c.var;
    const userId = c.var.user!.id;
    const mine = and(
      eq(schema.oauthConsent.id, c.req.param("id")),
      eq(schema.oauthConsent.userId, userId),
    );
    const [consent] = await db
      .select({ clientId: schema.oauthConsent.clientId, grantId: schema.oauthConsent.referenceId })
      .from(schema.oauthConsent)
      .innerJoin(
        schema.agentGrantWorkspace,
        and(
          eq(schema.agentGrantWorkspace.grantId, schema.oauthConsent.referenceId),
          eq(schema.agentGrantWorkspace.workspaceId, workspace.id),
        ),
      )
      .where(mine)
      .limit(1);
    if (!consent?.grantId) throw new AppError("NOT_FOUND");
    const { grantId } = consent;
    const [[{ left }]] = await db.batch([
      db
        .select({ left: count() })
        .from(schema.agentGrantWorkspace)
        .where(eq(schema.agentGrantWorkspace.grantId, grantId)),
      db
        .delete(schema.agentGrantWorkspace)
        .where(
          and(
            eq(schema.agentGrantWorkspace.grantId, grantId),
            eq(schema.agentGrantWorkspace.workspaceId, workspace.id),
          ),
        ),
    ]);
    if (left <= 1) {
      await db.batch([
        revokeRefreshTokens(db, userId, consent.clientId, grantId),
        // A trusted platform's client is its own (POST /platforms): it goes first, with its
        // agent_issuer row, before the grant's cascade takes that row.
        db
          .delete(schema.oauthClient)
          .where(
            inArray(
              schema.oauthClient.clientId,
              db
                .select({ clientId: schema.agentIssuer.clientId })
                .from(schema.agentIssuer)
                .where(eq(schema.agentIssuer.grantId, grantId)),
            ),
          ),
        db.delete(schema.oauthConsent).where(mine),
        db.delete(schema.agentGrant).where(eq(schema.agentGrant.id, grantId)),
      ]);
    }
    return c.json({ ok: true });
  });

/** The workspaces, without repeats, once the user is a member of every one of them. */
async function memberOfAll(db: Db, userId: string, ids: string[]) {
  const workspaceIds = [...new Set(ids)];
  const memberships = await db
    .select({ id: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(
      and(
        eq(schema.workspaceMember.userId, userId),
        inArray(schema.workspaceMember.workspaceId, workspaceIds),
      ),
    );
  if (memberships.length !== workspaceIds.length) throw new AppError("NOT_FOUND");
  return workspaceIds;
}

/** The consent that ties an agent's client to its grant, which its tokens find (agent-auth.ts). */
function insertConsent(
  db: Db,
  consent: { clientId: string; userId: string; grantId: string; scopes: string[] },
) {
  const now = new Date();
  return db.insert(schema.oauthConsent).values({
    id: crypto.randomUUID(),
    clientId: consent.clientId,
    userId: consent.userId,
    referenceId: consent.grantId,
    scopes: consent.scopes,
    createdAt: now,
    updatedAt: now,
  });
}

function grantWorkspaces(db: Db, grantId: string, workspaceIds: string[]) {
  return db
    .insert(schema.agentGrantWorkspace)
    .values(workspaceIds.map((workspaceId) => ({ grantId, workspaceId })));
}

/**
 * Revokes a client's refresh tokens for this user: all of them, or with `grantId`, that grant's
 * and the device grant's, which carry no grant (agent-auth.ts agentGrantClaim).
 */
function revokeRefreshTokens(db: Db, userId: string, clientId: string, grantId?: string) {
  const { referenceId } = schema.oauthRefreshToken;
  return db
    .update(schema.oauthRefreshToken)
    .set({ revoked: new Date() })
    .where(
      and(
        eq(schema.oauthRefreshToken.userId, userId),
        eq(schema.oauthRefreshToken.clientId, clientId),
        grantId ? or(eq(referenceId, grantId), isNull(referenceId)) : undefined,
        isNull(schema.oauthRefreshToken.revoked),
      ),
    );
}
