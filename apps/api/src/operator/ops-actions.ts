/**
 * The operator MCP server's changes (apps/ops), each in two steps. Called without a confirmation
 * token, an action only previews: it says what it would change and returns a token. Called again
 * with that token, it records the change in ops_audit and then applies it, so nothing changes without
 * a record. The token is an HMAC of the
 * operator, the action and its exact arguments, good for this five-minute window and the next, so
 * an agent can't apply something other than what the person saw.
 */
import { PLAN_IDS, PLANS, type PlanId } from "@relayrunner/billing";
import { isBillingProvider } from "@relayrunner/providers";
import { AppError } from "@relayrunner/errors";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { rootCause } from "../db/errors.ts";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import { checkPrices } from "../providers/prices/price-check.ts";
import { log } from "../log.ts";
import { utcDayKey } from "../time.ts";
import { base64url, fromBase64url } from "../base64url.ts";
import { canonicalJson } from "../canonical-json.ts";
import { checkRoleChange, setUserRole } from "./user-role.ts";
import { discardDeadLetter, getDeadLetter, replayDeadLetter } from "../ingest/dead-letters.ts";
import { routingPaused, setRoutingPaused } from "./routing-pause.ts";
import { backlogText, resealBacklog, resealSecrets } from "./reseal-secrets.ts";
import {
  limitsSource,
  planUsageLimits,
  setUsageLimits,
  type UsageLimits,
} from "../routing/usage-limits.ts";
import { setWorkspacePlan, STRIPE_REASON, workspacePlan } from "../workspace-plan.ts";
import { FEEDBACK_STATUSES, feedbackStatuses, setFeedbackStatus } from "./feedback-review.ts";
import { syncStatusReactions } from "./slack-feedback.ts";
import { type FlagPlan, planFlagChange, SetFlagArgs, writeFlag } from "./flag-admin.ts";
import { FeedbackReplyArgs, planFeedbackReply, sendFeedbackReply } from "./feedback-reply.ts";
import { grantTarget, MAX_GRANT_USD, usdText, writeGrant } from "./grant-credit.ts";
import { balanceMicros } from "../balance.ts";

const WINDOW_MS = 5 * 60_000;

interface ActionContext {
  env: Env;
  db: Db;
  operatorId: string;
  /** The confirm token, while applying. */
  confirm?: string;
}

type Preview<P> = { summary: string; before?: unknown } & (P extends undefined
  ? { plan?: P }
  : { plan: P });

interface Action<A, P = undefined> {
  args: z.ZodType<A>;
  /**
   * What applying would change, in a sentence, or an error when it can't be applied. An action that
   * works out its change while previewing returns that plan too: runOpsAction previews again right
   * before apply and hands apply the plan, so apply doesn't fetch it again. `before` is what the
   * change replaces, for the audit log.
   */
  preview(ctx: ActionContext, args: A): Promise<string | Preview<P>>;
  apply(ctx: ActionContext, args: A, plan: P): Promise<unknown>;
  /** Refuse the exact same arguments unless every earlier try failed, for changes that can't be repeated. */
  once?: boolean;
}

const action = <A, P = undefined>(spec: Action<A, P>) => spec;

const RerunInstallTask = z.discriminatedUnion("kind", [
  // One installation's last days of signals (reports/signals.ts).
  z.object({ kind: z.literal("signals"), installationId: z.number().int().positive() }),
  // What's left of an uninstalled installation (operator/admin-delete.ts).
  z.object({ kind: z.literal("forget-installation"), installationId: z.number().int().positive() }),
  // One provider connection's usage sync (providers/connections/provider-sync.ts).
  z.object({
    kind: z.literal("provider-sync"),
    workspaceId: z.string().min(1),
    provider: z.string().refine(isBillingProvider),
  }),
]);

const DeadLetterId = z.object({ id: z.string().min(1).max(200) });

const noDeadLetter = () => new AppError("NOT_FOUND", { message: "No such dead letter." });

/** One line naming a webhook dead letter, or NOT_FOUND. */
async function deadLetterLine(env: Env, id: string) {
  const letter = await getDeadLetter(env.DEAD_LETTERS, id);
  if (!letter) throw noDeadLetter();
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
      if (!letter) throw noDeadLetter();
      return { replayed: id };
    },
  }),

  discard_dead_letter: action({
    args: DeadLetterId,
    preview: async ({ env }, { id }) =>
      `Delete ${await deadLetterLine(env, id)} without processing it.`,
    async apply({ env }, { id }) {
      if (!(await discardDeadLetter(env.DEAD_LETTERS, id))) throw noDeadLetter();
      return { discarded: id };
    },
  }),

  rerun_install_task: action({
    args: RerunInstallTask,
    async preview({ db }, task) {
      if (task.kind === "forget-installation") {
        const { installation, workspaceId } = await findInstallationAndWorkspace(
          db,
          task.installationId,
        );
        if (!installation) throw new AppError("NOT_FOUND", { message: "No such installation." });
        if (workspaceId)
          throw new AppError("INVALID_REQUEST", {
            message: "That installation still has a workspace. Delete the workspace instead.",
          });
        return `Delete what's left of installation ${task.installationId} (${installation.accountLogin}), whose workspace is already gone.`;
      }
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
      // The arguments are already the queue's task shapes.
      await enqueueInstallationTasks(env, [task]);
      return { queued: true };
    },
  }),

  set_operator: action({
    args: z.object({ userId: z.string().min(1), operator: z.boolean() }),
    async preview({ db, operatorId }, { userId, operator }) {
      checkRoleChange(operatorId, userId, operator ? "operator" : null);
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
      const summary = operator
        ? `Make ${user.email} an operator: Admin in the dashboard and the operator MCP server.`
        : `Remove ${user.email}'s operator role.`;
      return { summary, before: { operator: isNow } };
    },
    async apply({ db, operatorId }, { userId, operator }) {
      return setUserRole(db, { userId: operatorId }, userId, operator ? "operator" : null);
    },
  }),

  pause_routing: action({
    args: z.object({
      workspaceId: z.string().min(1),
      paused: z.boolean(),
      reason: z.string().trim().max(500).optional(),
    }),
    async preview({ db }, { workspaceId, paused }) {
      const [workspace, pause] = await Promise.all([
        namedWorkspace(db, workspaceId),
        routingPaused(db, workspaceId),
      ]);
      if (Boolean(pause) === paused)
        throw new AppError("INVALID_REQUEST", {
          message: `Routing for ${workspace.name} is already ${paused ? "paused" : "on"}.`,
        });
      const summary = paused
        ? `Pause routing for ${workspace.name}: until resumed, each new job runs on its GitHub-hosted label, and a job without one fails its relay saying routing is paused. Re-runs of jobs that ran on a machine still go to a machine.`
        : `Resume routing for ${workspace.name}: jobs follow its runner order again.`;
      return { summary, before: { paused: Boolean(pause), reason: pause?.reason ?? null } };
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

  set_usage_limits: action({
    // A number sets that window's limit, null takes the limit off; `defaults` goes back to the
    // limits of the workspace's plan for all three.
    args: z.union([
      z.object({
        workspaceId: z.string().min(1),
        relaysPerMinute: z.number().int().positive().nullable(),
        relaysPerDay: z.number().int().positive().nullable(),
        jobsPerMonth: z.number().int().positive().nullable(),
        reason: z.string().trim().max(500).optional(),
      }),
      z.object({ workspaceId: z.string().min(1), defaults: z.literal(true) }),
    ]),
    async preview({ env, db }, args) {
      const [workspace, { limits: current, own, plan }, count] = await Promise.all([
        namedWorkspace(db, args.workspaceId),
        limitsSource(db, args.workspaceId),
        env.ROUTER.getByName(args.workspaceId).usage(),
      ]);
      const next = "defaults" in args ? planUsageLimits(plan.plan) : argsLimits(args);
      const today = count?.day === utcDayKey(Date.now()) ? count.dayCount : 0;
      const whose = "defaults" in args ? ` (the ${PLANS[plan.plan].name} plan's)` : "";
      const summary = `Set ${workspace.name}'s relay limits to ${limitsText(next)}${whose} (now ${limitsText(current)}; ${today.toLocaleString("en-US")} relays so far today, UTC). Past a relay limit, its jobs run on their GitHub-hosted label until the window resets; past the job cap, only finished jobs and runs are stored for the rest of the month. Takes effect within a few minutes.`;
      // Not `own`: the limits were its plan's, so set_usage_limits with defaults puts them back.
      return { summary, before: { limits: current, own } };
    },
    async apply({ db, operatorId }, args) {
      if ("defaults" in args) {
        const [{ plan }] = await Promise.all([
          workspacePlan(db, args.workspaceId),
          setUsageLimits(db, args.workspaceId, null),
        ]);
        return { workspaceId: args.workspaceId, limits: planUsageLimits(plan) };
      }
      const limits = argsLimits(args);
      await setUsageLimits(db, args.workspaceId, {
        ...limits,
        operatorId,
        reason: args.reason ?? null,
      });
      return { workspaceId: args.workspaceId, limits };
    },
  }),

  set_plan: action({
    args: z
      .object({
        workspaceId: z.string().min(1),
        plan: z.enum(PLAN_IDS),
        // When the plan ends (ISO 8601), for a trial. Left out, it doesn't end. Kept a string, so
        // the confirm token and the audit log cover it (canonicalJson has no Dates).
        endsAt: z.iso.datetime({ offset: true }).optional(),
        reason: z.string().trim().max(500).optional(),
      })
      .refine((args) => !(args.plan === "free" && args.endsAt), "Free doesn't end.")
      // Marks the rows a subscription wrote (workspace-plan.ts).
      .refine((args) => args.reason !== STRIPE_REASON, "That reason is kept for subscriptions."),
    async preview({ db }, args) {
      const [workspace, { own, plan: current }] = await Promise.all([
        namedWorkspace(db, args.workspaceId),
        limitsSource(db, args.workspaceId),
      ]);
      const endsAt = args.endsAt ? new Date(args.endsAt) : null;
      if (endsAt && endsAt.getTime() <= Date.now())
        throw new AppError("INVALID_REQUEST", { message: "endsAt is in the past." });
      const name = (id: PlanId) => PLANS[id].name;
      const until = endsAt ? ` until ${endsAt.toISOString()}, then Free` : "";
      const now = current.subscribed
        ? `${name(current.plan)}, paid through Stripe`
        : current.endsAt
          ? `${name(current.plan)} until ${current.endsAt.toISOString()}`
          : name(current.plan);
      const override = own
        ? " An operator set its own relay limits, and those still apply until set_usage_limits goes back to defaults."
        : "";
      const summary = `Move ${workspace.name} to ${name(args.plan)}${until} (now ${now}). Its limits become ${limitsText(planUsageLimits(args.plan))}.${override} Takes effect within a few minutes.`;
      return {
        summary,
        before: {
          plan: current.plan,
          endsAt: current.endsAt?.toISOString() ?? null,
          subscribed: current.subscribed,
        },
      };
    },
    async apply({ db, operatorId }, args) {
      const endsAt = args.endsAt ? new Date(args.endsAt) : null;
      await setWorkspacePlan(db, args.workspaceId, {
        plan: args.plan,
        endsAt,
        operatorId,
        reason: args.reason ?? null,
      });
      return {
        workspaceId: args.workspaceId,
        plan: args.plan,
        endsAt: endsAt?.toISOString() ?? null,
      };
    },
  }),

  // Balance credit from RelayRunner, not a payment (grant-credit.ts). Keyed by the confirm token, so
  // confirming the same preview twice grants once.
  grant_credit: action({
    args: z.object({
      workspaceId: z.string().min(1),
      // Whole cents, at most MAX_GRANT_USD.
      amountUsd: z
        .number()
        .positive()
        .max(MAX_GRANT_USD)
        .refine((usd) => Math.abs(usd * 100 - Math.round(usd * 100)) < 1e-6, "Whole cents only.")
        .refine((usd) => Math.round(usd * 100) >= 1, "At least one cent."),
      reason: z.string().trim().min(1).max(500),
    }),
    async preview({ db }, args) {
      const [workspace, balance] = await Promise.all([
        grantTarget(db, args.workspaceId),
        balanceMicros(db, args.workspaceId),
      ]);
      const micros = Math.round(args.amountUsd * 100) * 10_000;
      const summary = `Grant ${usdText(micros)} of balance credit to ${workspace.name} (balance ${usdText(balance)} → ${usdText(balance + micros)}), because: ${args.reason}. Nothing is charged; the workspace's Balance page shows it as credit from RelayRunner.`;
      return { summary, before: { balanceMicros: balance } };
    },
    async apply({ db, operatorId, confirm }, args) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(confirm ?? ""));
      const key = `grant:${base64url(new Uint8Array(digest))}`;
      const amountCents = Math.round(args.amountUsd * 100);
      const granted = await writeGrant(db, {
        workspaceId: args.workspaceId,
        amountCents,
        operatorId,
        key,
        reason: args.reason,
      });
      if (!granted)
        throw new AppError("INVALID_REQUEST", { message: "This grant was already applied." });
      return { workspaceId: args.workspaceId, amountUsd: amountCents / 100 };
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

  // Our own record of where feedback stands. The sender is never told.
  set_feedback_status: action({
    args: z.object({
      ids: z
        .array(z.string().min(1).max(100))
        .min(1)
        .max(50)
        .transform((ids) => [...new Set(ids)]),
      status: z.enum(FEEDBACK_STATUSES),
      note: z.string().trim().max(1000).optional(),
    }),
    async preview({ db }, { ids, status, note }) {
      const found = await feedbackStatuses(db, ids);
      const have = new Set(found.map((row) => row.id));
      const missing = ids.filter((id) => !have.has(id));
      if (missing.length)
        throw new AppError("NOT_FOUND", { message: `No feedback ${missing.join(", ")}.` });
      const label =
        status === "open"
          ? "open again (clearing its note)"
          : status.replace("wont_fix", "won't fix");
      const items = found
        .map((row) => `${row.id} (${row.status}): ${row.summary.slice(0, 80)}`)
        .join("; ");
      const why = note && status !== "open" ? ` with the note "${note}"` : "";
      const summary = `Mark ${found.length} piece${found.length === 1 ? "" : "s"} of feedback ${label}${why}, for our own records only (the sender isn't told): ${items}.`;
      return {
        summary,
        before: found.map((row) => ({ id: row.id, status: row.status, note: row.note })),
      };
    },
    async apply({ env, db, operatorId }, { ids, status, note }) {
      await setFeedbackStatus(db, ids, { status, note: note ?? null, operatorId });
      await syncStatusReactions(env, db, ids, status);
      return { ids, status };
    },
  }),

  // A one-off email to the person who sent a piece of feedback. The preview shows the whole email,
  // and confirming twice can't send it twice.
  email_feedback_sender: action({
    args: FeedbackReplyArgs,
    once: true,
    preview: ({ env, db }, args) => planFeedbackReply(env, db, args),
    async apply({ env }, { id }, email) {
      await sendFeedbackReply(env, email);
      return { emailed: id };
    },
  }),

  // A feature flag in Flagship, for one workspace, user, the operators or everyone.
  set_flag: action({
    args: SetFlagArgs,
    async preview({ env, db }, args) {
      const plan = await planFlagChange(env, db, args);
      return { summary: plan.preview, plan, before: plan.before };
    },
    async apply({ env }, { key }, plan: FlagPlan) {
      await writeFlag(env, plan);
      return { key, created: plan.create };
    },
  }),

  // Key rotation and the GitHub token backfill (docs/secret-keys.md).
  reseal_secrets: action({
    args: z.object({}),
    async preview({ env }) {
      const backlog = backlogText(await resealBacklog(env));
      if (backlog === "nothing")
        throw new AppError("INVALID_REQUEST", {
          message: "Every stored secret is already on the current keys.",
        });
      return `Seal ${backlog} again with the current keys (up to 200 of each per run).`;
    },
    async apply({ env }) {
      const done = await resealSecrets(env);
      return { resealed: backlogText(done), left: backlogText(await resealBacklog(env)) };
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
  const spec = OPS_ACTIONS[name] as Action<unknown, unknown>;
  const parsed = spec.args.safeParse(input ?? {});
  if (!parsed.success) throw new AppError("INVALID_REQUEST", { message: parsed.error.message });
  const args = parsed.data;
  const argsJson = canonicalJson(args);
  const key = await confirmKey(ctx.env);
  const message = (window: number) =>
    new TextEncoder().encode(["ops-confirm", ctx.operatorId, name, argsJson, window].join("\n"));
  const window = Math.floor(now / WINDOW_MS);
  if (confirm) {
    const mac = decodeToken(confirm);
    const valid =
      mac !== null &&
      ((await crypto.subtle.verify("HMAC", key, mac, message(window))) ||
        (await crypto.subtle.verify("HMAC", key, mac, message(window - 1))));
    if (!valid) throw new AppError("OPS_CONFIRM_INVALID");
  }
  const audit = schema.opsAudit;
  if (spec.once) {
    const [done] = await ctx.db
      .select({ at: audit.at, status: audit.status })
      .from(audit)
      .where(and(eq(audit.action, name), eq(audit.args, argsJson), ne(audit.status, "failed")))
      .limit(1);
    if (done)
      throw new AppError("INVALID_REQUEST", {
        message:
          done.status === "applied"
            ? `This was already done on ${done.at.toISOString()}.`
            : `This was started on ${done.at.toISOString()} and may have been done.`,
      });
  }
  // Run on apply too: what was true at the preview may not be now.
  const previewed = await spec.preview(ctx, args);
  const { summary, plan, before }: Preview<unknown> =
    typeof previewed === "string" ? { summary: previewed, plan: undefined } : previewed;
  if (!confirm) {
    const mac = await crypto.subtle.sign("HMAC", key, message(window));
    return { preview: summary, confirm: base64url(new Uint8Array(mac)) };
  }

  const id = crypto.randomUUID();
  await ctx.db.insert(audit).values({
    id,
    operatorId: ctx.operatorId,
    action: name,
    args: argsJson,
    summary,
    before: before ?? null,
    status: "started",
    at: new Date(now),
  });
  // A record left at "started" still says what was tried, so failing to update it isn't an error.
  const ended = (outcome: { status: "started" | "applied" | "failed"; error?: string }) =>
    ctx.db
      .update(audit)
      .set(outcome)
      .where(eq(audit.id, id))
      .catch((error: unknown) =>
        log.error("ops.audit_not_updated", "operator action's outcome not saved", {
          action: name,
          ...outcome,
          cause: rootCause(error),
        }),
      );
  let result: unknown;
  try {
    result = await spec.apply({ ...ctx, confirm }, args, plan);
  } catch (error) {
    await ended({
      status: changedNothing(error) ? "failed" : "started",
      error: errorMessage(rootCause(error)),
    });
    throw error;
  }
  await ended({ status: "applied" });
  log.info("ops.action_applied", "operator action applied", {
    userId: ctx.operatorId,
    action: name,
  });
  return { applied: summary, result };
}

/**
 * Whether apply's error says it was refused before it changed anything. Others, such as a lost
 * connection or a 5xx from Flagship, can come after the change was made. An email that didn't send
 * is taken as not sent, so it can be tried again.
 */
const changedNothing = (error: unknown) =>
  error instanceof AppError && (error.status < 500 || error.code === "EMAIL_NOT_SENT");

/** The latest confirmed actions, newest first, with how each ended. */
export async function opsAuditLog(db: Db, limit: number) {
  const rows = await db
    .select({
      at: schema.opsAudit.at,
      action: schema.opsAudit.action,
      args: schema.opsAudit.args,
      summary: schema.opsAudit.summary,
      before: schema.opsAudit.before,
      status: schema.opsAudit.status,
      error: schema.opsAudit.error,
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

function confirmKey(env: Env) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

// Only the token's one spelling counts: atob also takes padding, whitespace and other last
// characters for the same bytes, and grant_credit keys its credit by the token as given.
function decodeToken(token: string) {
  try {
    const mac = fromBase64url(token);
    return base64url(mac) === token ? mac : null;
  } catch {
    return null;
  }
}

function argsLimits(args: {
  relaysPerMinute: number | null;
  relaysPerDay: number | null;
  jobsPerMonth: number | null;
}): UsageLimits {
  return { minute: args.relaysPerMinute, day: args.relaysPerDay, jobsPerMonth: args.jobsPerMonth };
}

function limitsText(limits: UsageLimits) {
  const one = (limit: number | null, per: string) =>
    limit === null ? `no relay limit ${per}` : `${limit.toLocaleString("en-US")} relays ${per}`;
  const jobs =
    limits.jobsPerMonth === null
      ? "no job cap"
      : `${limits.jobsPerMonth.toLocaleString("en-US")} jobs a month`;
  const soft = limits.daySoft ? " (soft: jobs keep routing past it)" : "";
  return `${one(limits.minute, "a minute")}, ${one(limits.day, "a day")}${soft} and ${jobs}`;
}

/** The workspace's name, for a preview; NOT_FOUND when there's no such workspace. */
async function namedWorkspace(db: Db, workspaceId: string) {
  const [workspace] = await db
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!workspace) throw new AppError("NOT_FOUND", { message: "No such workspace." });
  return workspace;
}
