/**
 * Holds App installs and uninstalls for a couple of minutes, so several made together by one person
 * or in one GitHub enterprise reach operators as one ping (src/operator/install-pings.ts posts
 * them). Its own module so ensureWorkspace doesn't import the pings' queries.
 */
import { env } from "cloudflare:workers";
import type { WebhookEnterprise, WebhookSender } from "@relayrunner/github-webhooks";
import { isBotLogin } from "@relayrunner/api-types";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";

/** How long each install or uninstall waits for the next one like it. */
const HOLD_SECONDS = 2 * 60;

/** Who installed or uninstalled the App, and the enterprise the account is in, when GitHub says. */
export type InstallActor = {
  sender: WebhookSender | null;
  enterprise: WebhookEnterprise | null;
};

/** The last week's jobs of a workspace that's leaving. */
export type RecentUsage = {
  routedJobs: number;
  /** The wait 95% of its jobs started within, or null with too few jobs to say. */
  slowWaitMs: number | null;
};

/** An installation about to be forgotten (the `installation.deleted` webhook), read once for every consumer. */
export type Uninstall = {
  workspaceId: string;
  login: string;
  accountType: "organization" | "personal";
  /** Whole days it was installed. */
  days: number;
};

export const accountTypeOf = (githubType: string): Uninstall["accountType"] =>
  githubType === "Organization" ? "organization" : "personal";

/**
 * One held install or uninstall. An install's account is read when it's posted; an uninstall
 * carries everything, since its workspace is gone by then.
 */
export type InstallPing =
  | ({ kind: "install"; workspaceId: string } & InstallActor)
  | ({ kind: "uninstall"; usage: RecentUsage | null } & Uninstall & InstallActor);

export type HeldPing = typeof schema.operatorInstallPing.$inferSelect;

/** The ping's row key, and its operator_ping_sent key once posted. */
export const installPingKey = (ping: Pick<InstallPing, "kind" | "workspaceId">) =>
  `${ping.kind}:${ping.workspaceId}`;

/** Accounts that stand in for many people, so sharing one relates nothing. */
const isStandIn = (login: string) => login === "ghost" || isBotLogin(login);

/** The person and enterprise an installation webhook names. */
export function installActor(message: {
  sender?: WebhookSender | null;
  enterprise?: WebhookEnterprise | null;
}): InstallActor {
  const { sender = null, enterprise = null } = message;
  return { sender: sender && !isStandIn(sender.login) ? sender : null, enterprise };
}

/** Saves a held ping. One already held keeps its time, and takes `ping` when that names who acted. */
async function holdInstallPing(db: Db, ping: InstallPing) {
  const table = schema.operatorInstallPing;
  const insert = db.insert(table).values({ key: installPingKey(ping), at: new Date(), data: ping });
  await (ping.sender || ping.enterprise
    ? insert.onConflictDoUpdate({ target: table.key, set: { data: ping } })
    : insert.onConflictDoNothing());
}

/** Forgets one held ping. */
export async function dropInstallPing(db: Db, key: string) {
  await db.delete(schema.operatorInstallPing).where(eq(schema.operatorInstallPing.key, key));
}

/**
 * Holds a ping and queues the message that posts it. Returns false when it couldn't be held, such
 * as before the table's migration has run or when the queue refuses it, so the caller can ping on its own. Never throws.
 */
export async function queueInstallPing(db: Db, ping: InstallPing): Promise<boolean> {
  if (!((env ?? {}) as Partial<Env>).OPERATOR_PINGS) return true;
  try {
    await holdInstallPing(db, ping);
  } catch (error) {
    log.warn("operator.install_ping_not_held", "install ping not held for grouping", {
      kind: ping.kind,
      error,
    });
    return false;
  }
  const key = installPingKey(ping);
  if (await enqueueOperatorPing({ kind: "install_group", key }, HOLD_SECONDS)) return true;
  // Related pings would leave the group to this one, which has no message to post it.
  await dropInstallPing(db, key).catch(() => {});
  return false;
}
