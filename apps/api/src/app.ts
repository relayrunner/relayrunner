import { Hono } from "hono";
import { routePath } from "hono/route";
import { AppError } from "@relayrunner/errors";
import type { AccessIdentity } from "@relayrunner/access";
import type { AgentPrincipal } from "./auth/agent-auth.ts";
import type { Auth, Session } from "./auth/auth.ts";
import type { Db, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { Flags } from "@relayrunner/api-types";
import { respondError } from "./errors.ts";
import { requireAccess } from "./middleware/admin.ts";
import { agentReportLimits } from "./middleware/agent-reports.ts";
import { d1Session } from "./middleware/d1-session.ts";
import { withCatalog } from "./providers/catalog/provider-catalog.ts";
import { attachSession } from "./middleware/session.ts";
import { activityRoutes } from "./routes/activity.ts";
import { agentRoutes } from "./routes/agents.ts";
import { adminWebhookRoutes } from "./routes/admin-webhooks.ts";
import { adminRoutes } from "./routes/admin.ts";
import { opsRoutes } from "./routes/ops.ts";
import { authRoutes } from "./routes/auth.ts";
import { feedbackRoutes } from "./routes/feedback.ts";
import { flagRoutes } from "./routes/flags.ts";
import { modalRoutes } from "./routes/modal.ts";
import { chatChannelRoutes } from "./routes/chat-channels.ts";
import { telemetryRoutes } from "./routes/telemetry.ts";
import { logBucketRoutes } from "./routes/log-bucket.ts";
import { githubRoutes } from "./routes/github.ts";
import { healthRoutes } from "./routes/health.ts";
import { internalRoutes } from "./routes/internal.ts";
import { machineRoutes } from "./routes/machines/index.ts";
import { runnerPoolRoutes } from "./routes/runner-pools/index.ts";
import { runnerPoolStatusRoutes } from "./routes/runner-pools/status.ts";
import { meRoutes } from "./routes/me.ts";
import { unsubscribeRoutes } from "./unsubscribe.ts";
import { jobTimesRoutes } from "./routes/job-times.ts";
import { overviewRoutes } from "./routes/overview.ts";
import { signalRoutes } from "./routes/signals.ts";
import { stagingRoutes } from "./routes/staging.ts";
import { statusRoutes } from "./routes/status.ts";
import { providerTrustRoutes } from "./providers/routes/provider-trust.ts";
import { balanceRoutes } from "./routes/balance.ts";
import { billingRoutes } from "./routes/billing.ts";
import { slackRoutes } from "./routes/slack.ts";
import { stripeRoutes } from "./routes/stripe.ts";
import { providerRoutes } from "./providers/routes/providers.ts";
import { providerAccountRoutes } from "./providers/routes/provider-account.ts";
import { evaluationRoutes } from "./routes/evaluations.ts";
import { runRoutes } from "./routes/runs.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { usageRoutes } from "./routes/usage.ts";
import { workspaceRoutes } from "./routes/workspaces.ts";
import { renameSpan } from "./tracing.ts";
import { withLogContext } from "./log.ts";

export interface AppEnv {
  Bindings: Env;
  Variables: {
    auth: Auth;
    user: Session["user"] | null;
    session: Session["session"] | null;
    // Set by d1Session.
    db: Db;
    workspace: typeof schema.workspace.$inferSelect;
    role: string;
    // Set by requireAccess on /api/admin/*.
    accessIdentity: AccessIdentity;
    // The operator calling /api/ops/* (requireOpsOperator).
    operator: { id: string };
    // Set by attachSession when the request carries an agent access token (agent-auth.ts).
    agent?: AgentPrincipal;
    // Flag values already evaluated for this request (src/flags.ts).
    flags?: Partial<Flags>;
  };
}

// Everything lives under /api so the dashboard can call it same-origin.
export const app = new Hono<AppEnv>().basePath("/api");

// Every log line during a request carries its request id (Cloudflare's Ray ID), and the ids later
// middleware learns, such as the user (annotate). Name each request's trace after the route it
// matched (`GET /api/machines/:id`), so traces group by endpoint rather than by URL.
app.use("*", (c, next) => {
  const work = `${c.req.method} ${routePath(c, -1)}`; // also on slow queries (src/db/watch.ts)
  return withLogContext(
    { requestId: c.req.header("cf-ray") ?? crypto.randomUUID(), work },
    async () => {
      await next();
      renameSpan(work);
    },
  );
});

// Public routes. These never touch auth, and only the unsubscribe link touches D1.
app.route("/health", healthRoutes);
app.route("/status", statusRoutes);
// Verified or Community for the site's /integrations pages: reads the cached provider list only.
app.route("/provider-trust", providerTrustRoutes);
// Signed unsubscribe links from emails: no session, only D1 when one is used.
app.route("/unsubscribe", unsubscribeRoutes);
// Operator admin: everything under /api/admin checks the Access JWT (docs/cloudflare-access.md).
// Webhook dead letters need no session or D1, so they work while D1 is down.
app.use("/admin/*", requireAccess);
app.route("/admin/webhooks", adminWebhookRoutes);
// The operator MCP server (apps/ops): an access token for its own resource and an operator, checked
// on every call (middleware/ops.ts). Its tokens aren't the public server's, so it sits before
// attachSession.
app.route("/ops", opsRoutes);
// Stripe's webhook: signed by Stripe, so no session; it opens D1 itself.
app.route("/stripe", stripeRoutes);
// Slack's Events API for the RelayRunner Ops app: signed by Slack, so no session; it opens D1 itself.
app.route("/slack", slackRoutes);
// The Worker's requests to itself: signed, so no session.
app.route("/internal", internalRoutes);
// A pool credential grants one report operation and carries no user session.
app.route("/runner-pools", runnerPoolStatusRoutes);

// Everything below sees c.var.auth, c.var.user and c.var.session, and the provider list
// (withCatalog).
app.use("*", attachSession, agentReportLimits, d1Session, withCatalog);
app.route("/auth", authRoutes);
app.route("/staging", stagingRoutes);
app.route("/me", meRoutes);
app.route("/flags", flagRoutes);
app.route("/workspaces", workspaceRoutes);
app.route("/activity", activityRoutes);
app.route("/usage", usageRoutes);
app.route("/billing", billingRoutes);
app.route("/balance", balanceRoutes);
app.route("/overview", overviewRoutes);
app.route("/signals", signalRoutes);
app.route("/job-times", jobTimesRoutes);
app.route("/runs", runRoutes);
app.route("/jobs", jobRoutes);
app.route("/providers", providerRoutes);
app.route("/provider-account", providerAccountRoutes);
app.route("/evaluations", evaluationRoutes);
app.route("/github", githubRoutes);
app.route("/machines", machineRoutes);
app.route("/runner-pools", runnerPoolRoutes);
app.route("/agents", agentRoutes);
app.route("/feedback", feedbackRoutes);
app.route("/telemetry", telemetryRoutes);
app.route("/chat-channels", chatChannelRoutes);
app.route("/modal", modalRoutes);
app.route("/log-bucket", logBucketRoutes);
// Operator admin over D1 (users, workspaces, runner prices): Access (above) and an operator
// session.
app.route("/admin", adminRoutes);

app.notFound((c) => respondError(c, new AppError("NOT_FOUND")));
app.onError((error, c) => respondError(c, error));
