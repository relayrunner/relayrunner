// Agents that sign in without a person: workload authorization grants (WAG,
// draft-carleton-workload-authz-grant, and the MCP "workload identity federation" extension). An
// agent platform signs a short-lived JWT naming one of its agents; the agent sends it to the token
// endpoint as an RFC 7523 jwt-bearer grant and gets an agent access token for the MCP server.
//
// An owner or admin trusts a platform's issuer in Settings → Agents (routes/agents.ts POST
// /platforms). That writes an agent_issuer row with its own agent grant, OAuth client and consent,
// all belonging to the person who added it, so the tokens work exactly like a person's agent: the
// grant's workspaces, Allow changes, role checks on every write, Activity, and disconnecting in
// Settings. The platform's own name for the agent rides along in the token (AGENT_NAME_CLAIM) for
// Activity only, never for access.

import {
  consumeClientAssertion,
  extendOAuthProvider,
  getOAuthProviderApi,
} from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JWTPayload,
} from "jose";
import {
  AGENT_NAME_CLAIM,
  AGENT_READ_SCOPE,
  agentIssuer,
  agentResourceUrls,
} from "./agent-auth.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const WAG_PROFILE = "urn:ietf:params:oauth:grant-profile:wag";
const WAG_TYP = "oauth-wag+jwt";
// No refresh token: the agent signs a new grant when its token runs out.
const TOKEN_SECONDS = 5 * 60;
// Asymmetric algorithms only: never none or HMAC.
const ALGORITHMS = [
  "ES256",
  "ES384",
  "ES512",
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "EdDSA",
];

export function workloadGrant(env: Env) {
  return {
    id: "workload-authorization-grant",
    init(ctx) {
      extendOAuthProvider(ctx, {
        metadata: () => ({ authorization_grant_profiles_supported: [WAG_PROFILE] }),
        grants: {
          [JWT_BEARER_GRANT]: async ({ ctx, opts, grantType }) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            const assertion = typeof body.assertion === "string" ? body.assertion : "";
            const resources = agentResourceUrls(env, env.AGENTS_MCP_URL);
            const resource = typeof body.resource === "string" ? body.resource : resources[0];
            if (!resources.includes(resource)) {
              throw oauthError(
                "invalid_target",
                "Tokens from a workload grant are for the MCP server only.",
              );
            }

            const { registration, claims } = await verifyGrant(createDb(env.DB), assertion);
            // Single use, bounded lifetime and our issuer as the audience.
            await consumeClientAssertion(ctx, opts, {
              namespace: `wag:${registration.id}`,
              payload: claims,
              expectedAudience: agentIssuer(env),
            }).catch(() => {
              throw oauthError(
                "invalid_grant",
                "The grant was already used, has expired, or names another audience.",
              );
            });

            const provider = getOAuthProviderApi(
              ctx,
              { ...opts, accessTokenExpiresIn: TOKEN_SECONDS },
              grantType,
            );
            const client = await provider.getClient(registration.clientId);
            if (!client)
              throw oauthError("invalid_grant", "This agent platform is no longer trusted.");
            return provider.issueTokens({
              client,
              user: registration.user,
              scopes: [AGENT_READ_SCOPE],
              referenceId: registration.grantId,
              resources: [resource],
              accessTokenClaims: { [AGENT_NAME_CLAIM]: agentName(claims) },
            });
          },
        },
      });
    },
  } satisfies BetterAuthPlugin;
}

/**
 * Finds the one trusted platform a grant names and verifies its signature under that issuer's
 * keys. When the same issuer is trusted more than once, the grant picks one with aud_tenant, the
 * id Settings shows.
 */
async function verifyGrant(db: Db, assertion: string) {
  let unverified: JWTPayload;
  try {
    if (decodeProtectedHeader(assertion).typ !== WAG_TYP) throw new Error("typ");
    unverified = decodeJwt(assertion);
  } catch {
    throw oauthError("invalid_grant", `The assertion must be a JWT with typ ${WAG_TYP}.`);
  }
  const issuer = unverified.iss;
  if (!issuer) throw oauthError("invalid_grant", "The grant names no issuer.");
  const tenant = unverified.aud_tenant;
  const rows = await db
    .select({
      id: schema.agentIssuer.id,
      grantId: schema.agentIssuer.grantId,
      clientId: schema.agentIssuer.clientId,
      agentIds: schema.agentIssuer.agentIds,
      // The person who trusted it: its agents act as them.
      user: schema.user,
    })
    .from(schema.agentIssuer)
    .innerJoin(schema.agentGrant, eq(schema.agentGrant.id, schema.agentIssuer.grantId))
    .innerJoin(schema.user, eq(schema.user.id, schema.agentGrant.userId))
    .where(
      and(
        eq(schema.agentIssuer.issuer, issuer),
        typeof tenant === "string" ? eq(schema.agentIssuer.id, tenant) : undefined,
      ),
    )
    .limit(2);
  if (rows.length !== 1) {
    throw oauthError(
      "invalid_grant",
      rows.length === 0
        ? "No workspace trusts this issuer. An owner or admin adds it in Settings › Agents."
        : "Several workspaces trust this issuer. Send aud_tenant with the id from Settings › Agents.",
    );
  }
  const [registration] = rows;

  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(assertion, await issuerKeys(issuer), {
      issuer,
      algorithms: ALGORITHMS,
      requiredClaims: ["sub", "jti", "exp", "iat"],
      // Audience, lifetime and replay: consumeClientAssertion.
    }));
  } catch {
    throw oauthError("invalid_grant", "The grant's signature or claims didn't verify.");
  }
  const allowed = registration.agentIds;
  if (allowed && !allowed.includes(String(claims.agent_id)) && !allowed.includes(claims.sub!)) {
    throw oauthError("invalid_grant", "This agent isn't one the workspace trusts.");
  }
  return { registration, claims };
}

// Each issuer's key set, per isolate. jose refetches on a key id it hasn't seen.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * The issuer's keys, from the jwks_uri in its OpenID configuration, once that document names the
 * same issuer. Never from anything in the assertion itself.
 */
async function issuerKeys(issuer: string) {
  const cached = keySets.get(issuer);
  if (cached) return cached;
  const response = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  const config = (response.ok ? await response.json().catch(() => null) : null) as {
    issuer?: unknown;
    jwks_uri?: unknown;
  } | null;
  if (config?.issuer !== issuer || typeof config.jwks_uri !== "string") {
    throw new Error("issuer configuration doesn't match");
  }
  const jwksUri = new URL(config.jwks_uri);
  if (jwksUri.protocol !== "https:") throw new Error("jwks_uri must be https");
  const keys = createRemoteJWKSet(jwksUri);
  keySets.set(issuer, keys);
  return keys;
}

/** The platform's name for the agent, cut to 64 characters, or its id. */
function agentName(claims: JWTPayload) {
  const nickname = typeof claims.nickname === "string" ? claims.nickname.trim() : "";
  const name = nickname || (typeof claims.agent_id === "string" ? claims.agent_id : claims.sub!);
  return name.slice(0, 64);
}

/**
 * Links a trusted platform's client to the MCP server's resources, so its tokens may name them
 * (the provider checks each client's resources). Once, when it's trusted (routes/agents.ts).
 */
export function linkResources(db: Db, clientId: string, resources: string[]) {
  return db
    .insert(schema.oauthClientResource)
    .select(
      db
        .select({
          id: sql<string>`lower(hex(randomblob(16)))`.as("id"),
          clientId: sql<string>`${clientId}`.as("client_id"),
          resourceId: schema.oauthResource.identifier,
          metadata: sql<null>`null`.as("metadata"),
          createdAt: sql<number>`${Date.now()}`.as("created_at"),
        })
        .from(schema.oauthResource)
        .where(inArray(schema.oauthResource.identifier, resources)),
    )
    .onConflictDoNothing();
}

function oauthError(error: string, description: string) {
  return new APIError("BAD_REQUEST", { error, error_description: description });
}
