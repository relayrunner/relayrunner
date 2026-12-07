/**
 * The operator MCP server's changes (apps/ops), each in two steps. Called without a confirmation
 * token, an action only previews: it says what it would change and returns a token. Called again
 * with that token, it applies the change and records it in ops_audit. The token is an HMAC of the
 * operator, the action and its exact arguments, good for this five-minute window and the next, so
 * an agent can't apply something other than what the person saw.
 */
import { isBillingProvider } from "@relayrunner/providers";
import { AppError } from "@relayrunner/errors";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import { checkPrices } from "../providers/prices/price-check.ts";
import { syncTask } from "../providers/connections/provider-sync.ts";
import { log } from "../log.ts";
import { discardDeadLetter, getDeadLetter, replayDeadLetter } from "../ingest/dead-letters.ts";
import { routingPaused, setRoutingPaused } from "./routing-pause.ts";

const WINDOW_MS = 5 * 60_000;

interface ActionContext {
  env: Env;
  db: Db;
  operatorId: string;
}

interface Action<A> {
  args: z.ZodType<A>;
  /** What applying would change, in a sentence, or an error when it can't be applied. */
  preview(ctx: ActionContext, args: A): Promise<string>;
  apply(ctx: ActionContext, args: A): Promise<unknown>;
}

const action = <A>(spec: Action<A>) => spec;

const RerunInstallTask = z.discriminatedUnion("kind", [
  // One installation's last days of signals (reports/signals.ts).
  z.object({ kind: z.literal("signals"), installationId: z.number().int().positive() }),
  // One provider connection's usage sync (providers/connections/provider-sync.ts).
  z.object({
    kind: z.literal("provider-sync"),
    workspaceId: z.string().min(1),
    provider: z.string().refine(isBillingProvider),
  }),
]);

const DeadLetterId = z.object({ id: z.string().min(1).max(200) });

/** One line naming a webhook dead letter, or NOT_FOUND. */
async function deadLetterLine(env: Env, id: string) {
  const letter = await getDeadLetter(env.DEAD_LETTERS, id);
  if (!letter) throw new AppError("NOT_FOUND", { message: "No such dead letter." });
  const what = [letter.event, letter.action].filter(Boolean).join(".");
  const where = letter.repository ? ` for ${letter.repository}` : "";
  return `the ${what} webhook${where} (delivery ${letter.deliveryId}, failed ${letter.attempts} times: ${letter.lastError ?? "no error kept"})`;
}

export const OPS_ACTIONS = {
  // Webhook dead letters (ingest/dead-letters.ts), as Admin › Webhooks replays and discards them.
  replay_dead_letter: action({
    args: DeadLetterId,
    preview: async ({ env }, { id }) =>
      `Send ${await deadLetterLine(env, id)} back through the webhook queue, and remove the dead letter.`,
    async apply({ env }, { id }) {
      const letter = await replayDeadLetter(env.DEAD_LETTERS, env.WEBHOOK_QUEUE, id);
      if (!letter) throw new AppError("NOT_FOUND", { message: "No such dead letter." });
      return { replayed: id };
    },
  }),

  discard_dead_letter: action({
    args: DeadLetterId,
    preview: async ({ env }, { id }) =>
      `Delete ${await deadLetterLine(env, id)} without processing it.`,
    async apply({ env }, { id }) {
      if (!(await discardDeadLetter(env.DEAD_LETTERS, id)))
        throw new AppError("NOT_FOUND", { message: "No such dead letter." });
      return { discarded: id };
    },
  }),

  rerun_install_task: action({
    args: RerunInstallTask,
    async preview({ db }, task) {
      if (task.kind === "signals") {
        const [install] = await db
          .select({
            login: schema.githubInstallation.accountLogin,
            suspendedAt: schema.githubInstallation.suspendedAt,
          })
          .from(schema.githubInstallation)
          .where(eq(schema.githubInstallation.id, task.installationId))
          .limit(1);
        if (!install) throw new AppError("NOT_FOUND", { message: "No such installation." });
        if (install.suspendedAt)
          throw new AppError("INVALID_REQUEST", { message: "That installation is suspended." });
        return `Queue a signals refresh for installation ${task.installationId} (${install.login}).`;
      }
      const [connection] = await db
        .select({ lastSyncedAt: schema.providerConnection.lastSyncedAt })
        .from(schema.providerConnection)
        .where(
          and(
            eq(schema.providerConnection.workspaceId, task.workspaceId),
            eq(schema.providerConnection.provider, task.provider),
          ),
        )
        .limit(1);
      if (!connection) throw new AppError("NOT_FOUND", { message: "No such provider connection." });
      const last = connection.lastSyncedAt?.toISOString() ?? "never";
      return `Queue a ${task.provider} usage sync for workspace ${task.workspaceId} (last synced ${last}).`;
    },
    async apply({ env }, task) {
      await enqueueInstallationTasks(env, [
        task.kind === "signals"
          ? { kind: "signals", installationId: task.installationId }
          : syncTask(task.workspaceId, task.provider),
      ]);
      return { queued: true };
    },
  }),

  set_operator: action({
    args: z.object({ userId: z.string().min(1), operator: z.boolean() }),
    async preview({ db, operatorId }, { userId, operator }) {
      if (userId === operatorId && !operator) throw new AppError("CANNOT_DEMOTE_SELF");
      const [user] = await db
        .select({ email: schema.user.email, role: schema.user.role })
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .limit(1);
      if (!user) throw new AppError("NOT_FOUND", { message: "No such user." });
      const isNow = user.role === "operator";
      if (isNow === operator)
        throw new AppError("INVALID_REQUEST", {
          message: `${user.email} is already ${operator ? "an operator" : "not an operator"}.`,
        });
      return operator
        ? `Make ${user.email} an operator: Admin in the dashboard and the operator MCP server.`
        : `Remove ${user.email}'s operator role.`;
    },
    async apply({ db }, { userId, operator }) {
      await db
        .update(schema.user)
        .set({ role: operator ? "operator" : null })
        .where(eq(schema.user.id, userId));
      return { userId, operator };
    },
  }),

  pause_routing: action({
    args: z.object({
      workspaceId: z.string().min(1),
      paused: z.boolean(),
      reason: z.string().trim().max(500).optional(),
    }),
    async preview({ db }, { workspaceId, paused }) {
      const [workspace] = await db
        .select({ name: schema.workspace.name })
        .from(schema.workspace)
        .where(eq(schema.workspace.id, workspaceId))
        .limit(1);
      if (!workspace) throw new AppError("NOT_FOUND", { message: "No such workspace." });
      const pause = await routingPaused(db, workspaceId);
      if (Boolean(pause) === paused)
        throw new AppError("INVALID_REQUEST", {
          message: `Routing for ${workspace.name} is already ${paused ? "paused" : "on"}.`,
        });
      return paused
        ? `Pause routing for ${workspace.name}: until resumed, each of its jobs runs on its GitHub-hosted label, and a job without one fails its relay saying routing is paused.`
        : `Resume routing for ${workspace.name}: jobs follow its runner order again.`;
    },
    async apply({ db, operatorId }, { workspaceId, paused, reason }) {
      await setRoutingPaused(
        db,
        workspaceId,
        paused ? { operatorId, reason: reason ?? null } : null,
      );
      return { workspaceId, paused };
    },
  }),

  check_price_file: action({
    args: z.object({ provider: z.string().min(1).max(100) }),
    async preview({ db }, { provider }) {
      const [check] = await db
        .select({ checkedAt: schema.priceCheck.checkedAt, error: schema.priceCheck.error })
        .from(schema.priceCheck)
        .where(eq(schema.priceCheck.provider, provider))
        .limit(1);
      const last = check
        ? `last checked ${check.checkedAt.toISOString()}${check.error ? `, failed: ${check.error}` : ""}`
        : "never checked";
      return `Run the price check for ${provider} now (${last}). Changes from its own price file apply; others wait in Admin › Prices.`;
    },
    async apply({ env }, { provider }) {
      const [result] = await checkPrices(env, new Date(), fetch, provider);
      if (!result)
        throw new AppError("NOT_FOUND", { message: "That provider has no price page or file." });
      return result;
    },
  }),
};

export type OpsActionName = keyof typeof OPS_ACTIONS;

export function isOpsAction(name: string): name is OpsActionName {
  return Object.hasOwn(OPS_ACTIONS, name);
}

/**
 * Previews the action, or applies it when `confirm` is the token its preview gave. Arguments that
 * fail the action's schema are refused before either.
 */
export async function runOpsAction(
  ctx: ActionContext,
  name: OpsActionName,
  input: unknown,
  confirm: string | undefined,
  now = Date.now(),
) {
  const spec = OPS_ACTIONS[name] as Action<unknown>;
  const parsed = spec.args.safeParse(input ?? {});
  if (!parsed.success) throw new AppError("INVALID_REQUEST", { message: parsed.error.message });
  const args = parsed.data;
  // Checked again on apply: what was true at the preview may not be now.
  const summary = await spec.preview(ctx, args);
  const sign = (window: number) => confirmToken(ctx, name, args, window);
  const window = Math.floor(now / WINDOW_MS);
  if (!confirm) return { preview: summary, confirm: await sign(window) };
  const valid = (await sign(window)) === confirm || (await sign(window - 1)) === confirm;
  if (!valid) throw new AppError("OPS_CONFIRM_INVALID");

  const result = await spec.apply(ctx, args);
  await ctx.db.insert(schema.opsAudit).values({
    operatorId: ctx.operatorId,
    action: name,
    args: canonical(args),
    summary,
    at: new Date(now),
  });
  log.info("ops.action_applied", "operator action applied", {
    userId: ctx.operatorId,
    action: name,
  });
  return { applied: summary, result };
}

/** The latest applied actions, newest first. */
export async function opsAuditLog(db: Db, limit: number) {
  const rows = await db
    .select({
      at: schema.opsAudit.at,
      action: schema.opsAudit.action,
      args: schema.opsAudit.args,
      summary: schema.opsAudit.summary,
      operatorId: schema.opsAudit.operatorId,
      email: schema.user.email,
    })
    .from(schema.opsAudit)
    .leftJoin(schema.user, eq(schema.user.id, schema.opsAudit.operatorId))
    .orderBy(desc(schema.opsAudit.at))
    .limit(limit);
  return rows.map(({ at, args, ...row }) => ({
    ...row,
    at: at.toISOString(),
    args: JSON.parse(args) as unknown,
  }));
}

async function confirmToken(ctx: ActionContext, name: string, args: unknown, window: number) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(ctx.env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = ["ops-confirm", ctx.operatorId, name, canonical(args), window].join("\n");
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Buffer.from(mac).toString("base64url");
}

/** JSON with keys sorted at every level, so the same arguments always sign the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}
