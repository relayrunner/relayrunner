// Balance credit an operator gives a workspace (the grant_credit ops action), such as funding a test
// workspace or making good on a bad run. It isn't a payment: nothing goes through Stripe, and the
// workspace's Balance page shows it as credit from RelayRunner rather than as a member's top-up.
import { desc, eq } from "drizzle-orm";
import { AppError } from "@relayrunner/errors";
import { schema, type Db } from "../db/index.ts";
import { readBalance } from "../balance.ts";
import { log } from "../log.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";

/** balance_credit.source for an operator's grant. */
export const GRANT_SOURCE = "grant";

/** The most one grant can add, in US dollars. */
export const MAX_GRANT_USD = 500;

const MICROS_PER_CENT = 10_000;

/** Sources that are money a member paid; any other credit (grant, staging) came from RelayRunner. */
const PAID_SOURCES = new Set(["stripe", "auto_top_up"]);

export const isGranted = (source: string) => !PAID_SOURCES.has(source);

export const usdText = (micros: number) =>
  `${micros < 0 ? "-" : ""}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`;

/** The workspace's name and GitHub account, which every credit records; NOT_FOUND without one. */
export async function grantTarget(db: Db, workspaceId: string) {
  const [workspace] = await db
    .select({
      name: schema.workspace.name,
      accountId: schema.githubInstallation.accountId,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!workspace) throw new AppError("NOT_FOUND", { message: "No such workspace." });
  return workspace;
}

/**
 * Writes the grant once per `key`: the ops action keys it by its confirm token, so confirming the
 * same preview twice adds the credit once. Answers whether it wrote it, and pings the ops Slack
 * when it did.
 */
export async function writeGrant(
  db: Db,
  grant: {
    workspaceId: string;
    amountCents: number;
    operatorId: string;
    key: string;
    reason: string;
  },
): Promise<boolean> {
  const { accountId } = await grantTarget(db, grant.workspaceId);
  const table = schema.balanceCredit;
  const inserted = await db
    .insert(table)
    .values({
      id: crypto.randomUUID(),
      workspaceId: grant.workspaceId,
      githubAccountId: accountId,
      amountMicros: grant.amountCents * MICROS_PER_CENT,
      source: GRANT_SOURCE,
      idempotencyKey: grant.key,
      createdBy: grant.operatorId,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: table.idempotencyKey })
    .returning({ id: table.id });
  const [row] = inserted;
  if (!row) return false;
  log.info("balance.granted", "an operator granted balance credit", {
    workspaceId: grant.workspaceId,
    userId: grant.operatorId,
    amountCents: grant.amountCents,
  });
  // Every grant goes to the ops Slack, so the other operators see it.
  await enqueueOperatorPing({ kind: "credit_granted", creditId: row.id, reason: grant.reason });
  return true;
}

/** The workspace's balance and its latest credits, for Admin › Workspaces' detail page. */
export async function adminBalance(db: Db, workspaceId: string, limit = 8) {
  await grantTarget(db, workspaceId);
  const credit = schema.balanceCredit;
  const [balance, credits] = await Promise.all([
    readBalance(db, workspaceId),
    db
      .select({
        id: credit.id,
        amountMicros: credit.amountMicros,
        source: credit.source,
        createdAt: credit.createdAt,
        by: schema.user.name,
      })
      .from(credit)
      .leftJoin(schema.user, eq(schema.user.id, credit.createdBy))
      .where(eq(credit.workspaceId, workspaceId))
      .orderBy(desc(credit.createdAt), desc(credit.id))
      .limit(limit),
  ]);
  return {
    balanceMicros: balance.balanceMicros,
    heldMicros: balance.heldMicros,
    spendableMicros: balance.spendableMicros,
    credits: credits.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
  };
}
