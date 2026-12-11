// A workspace's own Modal account (the Modal provider page's Connection tab, behind the
// `provider-modal` flag): save, check and remove the Modal token that the Router's Modal step starts
// sandboxes with (src/sandboxes/modal.ts). The token secret goes in encrypted and never comes back out.
import type { ImageSource, ModalCredentials } from "@relayrunner/modal-launcher/protocol";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { modalLauncher } from "../../durable-objects/modal-launcher.ts";
import type { ConnectionChange } from "./provider-connections.ts";
import { openToken, sealToken, tokenHint, type TokenKeys } from "./provider-tokens.ts";

/** The additional data its token secret is sealed with (provider-tokens.ts). */
export const MODAL_PURPOSE = "modal";
export const DEFAULT_MAX_SANDBOXES = 5;
export const MAX_SANDBOXES_LIMIT = 50;

/** What the dashboard sees of the connection: never the secret. */
export interface ModalConnectionView {
  connected: boolean;
  tokenId: string | null;
  // The secret's last four characters.
  secretHint: string | null;
  environment: string | null;
  // The base image jobs start from (a Modal Image name or id, or a registry tag); null for
  // GitHub's runner image.
  image: string | null;
  // Where image points; null when it was saved without one (read from the text).
  imageSource: ImageSource | null;
  maxSandboxes: number;
}

export interface ModalSettings {
  tokenId: string;
  tokenSecret: string;
  environment: string | null;
  image: string | null;
  imageSource: ImageSource | null;
  maxSandboxes: number;
}

type Row = typeof schema.modalConnection.$inferSelect;

async function row(db: Db, workspaceId: string): Promise<Row | undefined> {
  const [found] = await db
    .select()
    .from(schema.modalConnection)
    .where(eq(schema.modalConnection.workspaceId, workspaceId))
    .limit(1);
  return found;
}

export async function modalConnectionView(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
): Promise<ModalConnectionView> {
  const found = await row(db, workspaceId);
  if (!found)
    return {
      connected: false,
      tokenId: null,
      secretHint: null,
      environment: null,
      image: null,
      imageSource: null,
      maxSandboxes: DEFAULT_MAX_SANDBOXES,
    };
  const secret = await openToken(env, workspaceId, MODAL_PURPOSE, found.tokenSecret).catch(
    () => "",
  );
  return {
    connected: true,
    tokenId: found.tokenId,
    secretHint: secret ? tokenHint(secret) : null,
    environment: found.environment,
    image: found.image,
    imageSource: found.imageSource,
    maxSandboxes: found.maxSandboxes,
  };
}

/** The workspace's Modal token, base image and pool limit, or null when it hasn't connected Modal. */
export async function modalAccount(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
): Promise<{
  credentials: ModalCredentials;
  image: string | null;
  imageSource: ImageSource | null;
  maxSandboxes: number;
} | null> {
  const found = await row(db, workspaceId);
  if (!found) return null;
  return {
    credentials: {
      tokenId: found.tokenId,
      tokenSecret: await openToken(env, workspaceId, MODAL_PURPOSE, found.tokenSecret),
      ...(found.environment ? { environment: found.environment } : {}),
    },
    image: found.image,
    imageSource: found.imageSource,
    maxSandboxes: found.maxSandboxes,
  };
}

export type SaveResult =
  | { ok: true; view: ModalConnectionView; change: ConnectionChange | null }
  | {
      ok: false;
      error: "PROVIDER_TOKEN_REJECTED" | "PROVIDER_UNREACHABLE" | "INVALID_REQUEST";
      message: string;
    };

/**
 * Check the token with Modal (it finds or creates the `relayrunner` app), then save it. A blank
 * secret keeps the saved one, so the pool limit can change without pasting the token again.
 */
export async function saveModalConnection(
  env: Env,
  db: Db,
  workspaceId: string,
  userId: string,
  settings: Omit<ModalSettings, "tokenSecret"> & { tokenSecret: string | null },
): Promise<SaveResult> {
  const existing = await row(db, workspaceId);
  const tokenSecret =
    settings.tokenSecret ??
    (existing ? await openToken(env, workspaceId, MODAL_PURPOSE, existing.tokenSecret) : null);
  if (!tokenSecret)
    return { ok: false, error: "PROVIDER_TOKEN_REJECTED", message: "Paste the token secret." };
  const launcher = modalLauncher(env, workspaceId);
  if (!launcher)
    return { ok: false, error: "PROVIDER_UNREACHABLE", message: "Modal isn't set up here." };
  const checked = await launcher.run({
    kind: "verify",
    credentials: {
      tokenId: settings.tokenId,
      tokenSecret,
      ...(settings.environment ? { environment: settings.environment } : {}),
    },
    image: settings.image,
    imageSource: settings.imageSource,
  });
  if (!checked.ok)
    return {
      ok: false,
      error:
        checked.reason === "auth"
          ? "PROVIDER_TOKEN_REJECTED"
          : checked.reason === "image"
            ? "INVALID_REQUEST"
            : "PROVIDER_UNREACHABLE",
      message: checked.message,
    };
  const values = {
    tokenId: settings.tokenId,
    tokenSecret: await sealToken(env, workspaceId, MODAL_PURPOSE, tokenSecret),
    environment: settings.environment,
    image: settings.image,
    imageSource: settings.image ? settings.imageSource : null,
    maxSandboxes: settings.maxSandboxes,
    connectedBy: userId,
    updatedAt: new Date(),
  };
  await db
    .insert(schema.modalConnection)
    .values({ workspaceId, ...values })
    .onConflictDoUpdate({ target: schema.modalConnection.workspaceId, set: values });
  return {
    ok: true,
    view: await modalConnectionView(env, db, workspaceId),
    // Other settings changing isn't a token change.
    change: !existing ? "connected" : settings.tokenSecret ? "replaced" : null,
  };
}

/** Forget the workspace's Modal account. Whether there was one, for Activity. */
export async function removeModalConnection(db: Db, workspaceId: string) {
  const deleted = await db
    .delete(schema.modalConnection)
    .where(eq(schema.modalConnection.workspaceId, workspaceId))
    .returning({ workspaceId: schema.modalConnection.workspaceId });
  return deleted.length > 0;
}

/** The workspace's sandbox limit, or null when it hasn't connected Modal. */
export async function modalSandboxLimit(db: Db, workspaceId: string) {
  return (await row(db, workspaceId))?.maxSandboxes ?? null;
}

/** Whether the workspace connected Modal, without opening the token. */
export async function hasModalConnection(db: Db, workspaceId: string) {
  return !!(await row(db, workspaceId));
}

export type ModalListResult<T> =
  | { ok: true; items: T[] }
  | { ok: false; error: "PROVIDER_TOKEN_REJECTED" | "PROVIDER_UNREACHABLE"; message: string };

/**
 * Ask the workspace's Modal account, with its saved token, for its environments or for the Images
 * published under a name in an environment (the saved one when environment is undefined). Null when
 * it hasn't connected Modal.
 */
export async function listModal(
  env: Env,
  db: Db,
  workspaceId: string,
  what: "environments" | "images",
  environment?: string | null,
): Promise<ModalListResult<{ name: string; default?: boolean; updatedAt?: number }> | null> {
  const account = await modalAccount(env, db, workspaceId);
  if (!account) return null;
  const launcher = modalLauncher(env, workspaceId);
  if (!launcher)
    return { ok: false, error: "PROVIDER_UNREACHABLE", message: "Modal isn't set up here." };
  const { environment: _saved, ...token } = account.credentials;
  const target = environment === undefined ? _saved : environment || undefined;
  const credentials: ModalCredentials = { ...token, ...(target ? { environment: target } : {}) };
  const answer =
    what === "environments"
      ? await launcher.run({ kind: "environments", credentials })
      : await launcher.run({ kind: "images", credentials });
  if (!answer.ok)
    return {
      ok: false,
      error: answer.reason === "auth" ? "PROVIDER_TOKEN_REJECTED" : "PROVIDER_UNREACHABLE",
      message: answer.message,
    };
  return { ok: true, items: "environments" in answer ? answer.environments : answer.images };
}
