import { resetDays } from "../minutes/reset-days.ts";
import { isBillingProvider } from "@relayrunner/providers";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppEnv } from "../../app.ts";
import { blacksmithDirectMinutes, blacksmithMinutes } from "../minutes/blacksmith-minutes.ts";
import { jogMinutesView, spendMinutes } from "../minutes/spend-minutes.ts";
import { createDb, schema } from "../../db/index.ts";
import { groundboxMinutesView, readGroundboxAccount } from "../connections/groundbox-account.ts";
import { avreaMinutesView, readAvreaMinutes } from "../connections/avrea-account.ts";
import { requireUser } from "../../middleware/session.ts";
import { requireWorkspace } from "../../middleware/workspace.ts";
import { isCatalogProvider, loadCatalog } from "../catalog/provider-catalog.ts";
import {
  connectProvider,
  disconnectProvider,
  listConnections,
  parseOptions,
  testConnection,
} from "../connections/provider-connections.ts";
import { providerReport, providersOverview } from "../../reports/provider-report.ts";
import { loadPriceBook } from "../prices/prices.ts";
import { freeMinuteUsd, workspaceSpendTotals, workspaceSpend } from "../prices/provider-spend.ts";
import { providerTrends } from "../../reports/provider-trends.ts";
import { chartBuckets, requireWindow } from "../../reports/report-window.ts";
import { RAW_RETENTION_DAYS } from "../../time.ts";
import { DEFAULT_DAYS } from "../../reports/job-times.ts";
import { requireManager } from "../../auth/roles.ts";
import { dashboardPath } from "../../github/github.ts";
import { log } from "../../log.ts";
import {
  authorizeUrl,
  boatOAuthConfigured,
  exchangeCode,
  pkce,
} from "../connections/boat-oauth.ts";
import { boatReadiness, saveBoatGrant } from "../connections/boat-connect.ts";
import { signInProviders } from "../connections/provider-setup.ts";
import {
  GROUNDBOX_SIGN_IN_HINT,
  authorizeUrl as groundboxAuthorizeUrl,
  exchangeCode as groundboxExchangeCode,
  groundboxOAuthConfigured,
  revokeKey,
  revokeSignInKey,
  signInKey,
} from "../connections/groundbox-oauth.ts";
import { and, eq } from "drizzle-orm";
import { connectionChanged } from "./connection-activity.ts";
import { AppError } from "@relayrunner/errors";

const ConnectBody = z.object({
  token: z.string().trim().min(8).max(4096),
  options: z.record(z.string(), z.string()).optional(),
});

// The Providers page and each provider's page: the workspace's jobs over ?from=&to= or the last
// ?days=N days (default 14), as far back as job_timing keeps each job.
const RANGE = { maxDays: RAW_RETENTION_DAYS, defaultDays: DEFAULT_DAYS };

// "Connect Boat" (src/providers/connections/boat-oauth.ts): the PKCE verifier and state ride in a cookie scoped
// to these routes for the trip to Boat and back, so neither shows up in a URL.
const BOAT_OAUTH_COOKIE = "rr_boat_oauth";
const BOAT_OAUTH_PATH = "/api/providers/boat";
const BOAT_LANDING = "/providers/boat/evaluate";
const BoatOAuthCookie = z.object({
  state: z.string(),
  verifier: z.string(),
  workspaceId: z.string(),
  next: z.string(),
});

// "Connect with Groundbox" (src/providers/connections/groundbox-oauth.ts): the same trip as Boat's, with its own
// cookie, landing on Groundbox's Connection tab by default.
const GROUNDBOX_OAUTH_COOKIE = "rr_groundbox_oauth";
const GROUNDBOX_OAUTH_PATH = "/api/providers/groundbox";
const GROUNDBOX_LANDING = "/providers/groundbox?view=connection";

/** `next` with ?<provider>=<outcome> added, for the page to say what happened. */
function landing(
  next: string,
  outcome: "connected" | "cancelled" | "failed",
  provider: "boat" | "groundbox" = "boat",
) {
  const url = new URL(next, "https://dashboard.invalid");
  url.searchParams.set(provider, outcome);
  return `${url.pathname}${url.search}`;
}

/** The OAuth trip's cookie, or null when it's missing or not ours. */
function readTripCookie(raw: string | undefined) {
  try {
    const parsed = BoatOAuthCookie.safeParse(JSON.parse(raw ?? ""));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const providerRoutes = new Hono<AppEnv>()
  // Every provider, with the ones operators changed or added in the admin. Signed-in users only;
  // the docs site reads the code list.
  .get("/catalog", requireUser, async (c) =>
    c.json({ providers: await loadCatalog(createDb(c.env.DB)) }),
  )
  // Each provider a workspace can connect, and what it has synced. Any member can look; only owners
  // and admins change them. Tokens never come back.
  .get("/connections", requireUser, requireWorkspace, async (c) =>
    c.json({
      connections: await listConnections(c.var.db, c.var.workspace.id),
      // Providers that connect in one trip through their own sign-in here, besides a pasted token.
      signIn: signInProviders(c.env),
    }),
  )
  // The Router's Blacksmith step: the workspace's free Blacksmith minutes this month, counted from
  // its Blacksmith connection, or why they can't be, with the share from jobs that skipped the router.
  .get("/blacksmith/minutes", requireUser, requireWorkspace, async (c) => {
    const [minutes, direct] = await Promise.all([
      blacksmithMinutes(c.var.db, c.var.workspace.id),
      blacksmithDirectMinutes(c.var.db, c.var.workspace.id),
    ]);
    // The daily totals and the job list sync separately, so the jobs can run a little ahead.
    return c.json({
      ...minutes,
      direct: { ...direct, minutes: Math.min(direct.minutes, minutes.usedMinutes) },
    });
  })
  // The Router's Checklane and Jog steps: the workspace's GitHub account's free minutes there this
  // month, counted from the jobs RelayRunner has seen finish. Nothing to connect, though a Jog
  // connection gives Jog's own count.
  .get("/checklane/minutes", requireUser, requireWorkspace, async (c) =>
    c.json(await spendMinutes(c.var.db, c.var.workspace.installationId, "checklane")),
  )
  // Jog's own count when the workspace connected Jog, else RelayRunner's estimate.
  .get("/jog/minutes", requireUser, requireWorkspace, async (c) => {
    const { id } = c.var.workspace;
    const [reported, estimate] = await Promise.all([
      // Through the Router, which shares one reading and leaves Jog alone when it asks.
      c.env.ROUTER.getByName(id)
        .reportedMinutes(id, "jog")
        .catch((error: unknown) => {
          log.warn("provider.account_unreadable", "reported minutes unreadable", {
            workspaceId: id,
            provider: "jog",
            error,
          });
          return null;
        }),
      spendMinutes(c.var.db, c.var.workspace.installationId, "jog"),
    ]);
    return c.json(jogMinutesView(reported, estimate));
  })
  // The Router's Avrea step: its free-tier minutes this period, read live from the workspace's
  // Avrea connection, or why they can't be.
  .get("/avrea/minutes", requireUser, requireWorkspace, async (c) =>
    c.json(avreaMinutesView(await readAvreaMinutes(c.env, c.var.db, c.var.workspace.id))),
  )
  // The Router's Groundbox step: its free minutes this month and whether it's holding jobs, read
  // live from the workspace's Groundbox connection, or why they can't be.
  .get("/groundbox/minutes", requireUser, requireWorkspace, async (c) =>
    c.json(groundboxMinutesView(await readGroundboxAccount(c.env, c.var.db, c.var.workspace.id))),
  )
  // The Router's spend bars: what the workspace's GitHub account has spent on each priced
  // provider this month, at list prices, in dollars, and against each one-time limit (`totals`,
  // since it was last reset). GitHub-hosted's comes from its own billing (GET /api/usage/actions
  // netAmount), not from here. `resetDays` has the day each provider's month starts on, where it
  // isn't the 1st, and `reportedDays` the day a connected provider says its own does. A provider with
  // free minutes caps only what's spent past them (paidUsd), from what one is worth
  // (`freeMinuteUsd`) and what the provider itself billed (`billed`).
  .get("/spend", requireUser, requireWorkspace, async (c) => {
    const { db, workspace } = c.var;
    const { installationId } = workspace;
    const [month, totals, book] = await Promise.all([
      resetDays(db, installationId).then(async (days) => ({
        ...(await workspaceSpend(db, installationId, days.resetDays)),
        ...days,
      })),
      workspaceSpendTotals(db, installationId),
      loadPriceBook(db),
    ]);
    return c.json({ ...month, totals, freeMinuteUsd: freeMinuteUsd(book) });
  })
  // Evaluate's Boat Connect step: whether Boat can run the workspace's jobs yet, read live.
  .get("/boat/readiness", requireUser, requireWorkspace, async (c) =>
    c.json(await boatReadiness(c.env, c.var.db, c.var.workspace.id)),
  )
  // Send the browser to Boat's sign-in, to come back to /boat/callback and then ?next=.
  .get("/boat/connect", requireUser, requireWorkspace, requireManager, async (c) => {
    if (!boatOAuthConfigured(c.env)) throw new AppError("PROVIDER_SIGN_IN_UNAVAILABLE");
    // Boat comes back to the one registered host, so the cookie has to be set there.
    const production = new URL(c.env.BETTER_AUTH_URL).origin;
    const here = new URL(c.req.url);
    if (here.origin !== production)
      return c.redirect(`${production}${here.pathname}${here.search}`);
    const { verifier, challenge, state } = await pkce();
    const cookie = {
      state,
      verifier,
      workspaceId: c.var.workspace.id,
      next: dashboardPath(c.req.query("next")) ?? BOAT_LANDING,
    } satisfies z.infer<typeof BoatOAuthCookie>;
    setCookie(c, BOAT_OAUTH_COOKIE, JSON.stringify(cookie), {
      path: BOAT_OAUTH_PATH,
      httpOnly: true,
      secure: here.protocol === "https:",
      // Boat's redirect back is a top-level GET, which Lax cookies ride along on.
      sameSite: "Lax",
      maxAge: 15 * 60,
    });
    return c.redirect(authorizeUrl(c.env, { challenge, state }));
  })
  .get("/boat/callback", requireUser, requireWorkspace, requireManager, async (c) => {
    const raw = getCookie(c, BOAT_OAUTH_COOKIE);
    deleteCookie(c, BOAT_OAUTH_COOKIE, { path: BOAT_OAUTH_PATH });
    const saved = BoatOAuthCookie.safeParse(
      (() => {
        try {
          return JSON.parse(raw ?? "");
        } catch {
          return null;
        }
      })(),
    );
    if (!saved.success) return c.redirect(landing(BOAT_LANDING, "failed"));
    const { state, verifier, workspaceId, next } = saved.data;
    if (c.req.query("error") === "access_denied") return c.redirect(landing(next, "cancelled"));
    const code = c.req.query("code");
    // The state proves this browser started the trip; the workspace must still be the one it was
    // for, so a switch meanwhile can't connect Boat to another.
    if (!code || c.req.query("state") !== state || workspaceId !== c.var.workspace.id)
      return c.redirect(landing(next, "failed"));
    try {
      const grant = await exchangeCode(c.env, { code, verifier });
      const change = await saveBoatGrant(c.env, c.var.db, {
        workspaceId,
        userId: c.var.user!.id,
        grant,
      });
      await connectionChanged(c, "boat", change);
    } catch (error) {
      log.warn("provider.boat_connect_failed", "boat oauth connect failed", { workspaceId, error });
      return c.redirect(landing(next, "failed"));
    }
    return c.redirect(landing(next, "connected"));
  })
  // Send the browser to Groundbox's sign-in, to come back to /groundbox/callback and then ?next=.
  .get("/groundbox/connect", requireUser, requireWorkspace, requireManager, async (c) => {
    if (!groundboxOAuthConfigured(c.env)) throw new AppError("PROVIDER_SIGN_IN_UNAVAILABLE");
    // Groundbox comes back to the one registered host, so the cookie has to be set there.
    const production = new URL(c.env.BETTER_AUTH_URL).origin;
    const here = new URL(c.req.url);
    if (here.origin !== production)
      return c.redirect(`${production}${here.pathname}${here.search}`);
    const { verifier, challenge, state } = await pkce();
    const cookie = {
      state,
      verifier,
      workspaceId: c.var.workspace.id,
      next: dashboardPath(c.req.query("next")) ?? GROUNDBOX_LANDING,
    } satisfies z.infer<typeof BoatOAuthCookie>;
    setCookie(c, GROUNDBOX_OAUTH_COOKIE, JSON.stringify(cookie), {
      path: GROUNDBOX_OAUTH_PATH,
      httpOnly: true,
      secure: here.protocol === "https:",
      // Groundbox's redirect back is a top-level GET, which Lax cookies ride along on.
      sameSite: "Lax",
      maxAge: 15 * 60,
    });
    return c.redirect(groundboxAuthorizeUrl(c.env, { challenge, state }));
  })
  .get("/groundbox/callback", requireUser, requireWorkspace, requireManager, async (c) => {
    const saved = readTripCookie(getCookie(c, GROUNDBOX_OAUTH_COOKIE));
    deleteCookie(c, GROUNDBOX_OAUTH_COOKIE, { path: GROUNDBOX_OAUTH_PATH });
    if (!saved) return c.redirect(landing(GROUNDBOX_LANDING, "failed", "groundbox"));
    const { state, verifier, workspaceId, next } = saved;
    if (c.req.query("error") === "access_denied")
      return c.redirect(landing(next, "cancelled", "groundbox"));
    const code = c.req.query("code");
    // The state proves this browser started the trip; the workspace must still be the one it was
    // for, so a switch meanwhile can't connect Groundbox to another.
    if (!code || c.req.query("state") !== state || workspaceId !== c.var.workspace.id)
      return c.redirect(landing(next, "failed", "groundbox"));
    try {
      const key = await groundboxExchangeCode(c.env, { code, verifier });
      // A key an earlier "Connect with Groundbox" made, to end once the new one is saved.
      const previous = await signInKey(c.env, c.var.db, workspaceId);
      // Saved as a pasted key would be: one read proves it works, then the first sync is queued.
      const result = await connectProvider(c.env, c.var.db, {
        workspaceId,
        provider: "groundbox",
        token: key,
        options: {},
        userId: c.var.user!.id,
      });
      if (!result.ok) throw new Error(result.message);
      await c.var.db
        .update(schema.providerConnection)
        .set({ tokenHint: GROUNDBOX_SIGN_IN_HINT })
        .where(
          and(
            eq(schema.providerConnection.workspaceId, workspaceId),
            eq(schema.providerConnection.provider, "groundbox"),
          ),
        );
      await connectionChanged(c, "groundbox", result.change);
      if (previous && previous !== key) await revokeKey(previous);
    } catch (error) {
      log.warn("provider.groundbox_connect_failed", "groundbox oauth connect failed", {
        workspaceId,
        error,
      });
      return c.redirect(landing(next, "failed", "groundbox"));
    }
    return c.redirect(landing(next, "connected", "groundbox"));
  })
  .use("/:provider/connection/*", requireUser, requireWorkspace, requireManager)
  // Save (or replace) a token, after one read proves it works. Then sync right away.
  .put("/:provider/connection", async (c) => {
    const provider = c.req.param("provider");
    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    const parsed = ConnectBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", { message: "Paste the whole token." });
    const options = parseOptions(provider, parsed.data.options);
    if (!options)
      throw new AppError("INVALID_REQUEST", {
        message: "Fill in every field, and choose one of the listed options.",
      });
    const result = await connectProvider(c.env, c.var.db, {
      workspaceId: c.var.workspace.id,
      provider,
      token: parsed.data.token,
      options,
      userId: c.var.user!.id,
    });
    // The provider's own words go in details; the message says what to do.
    if (!result.ok) throw new AppError(result.error, { details: { reason: result.message } });
    await connectionChanged(c, provider, result.change);
    return c.json(result.connection);
  })
  // Check the saved token still works.
  .post("/:provider/connection/test", async (c) => {
    const provider = c.req.param("provider");
    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    const result = await testConnection(c.env, c.var.db, c.var.workspace.id, provider);
    if (!result) throw new AppError("PROVIDER_NOT_CONNECTED");
    return c.json(result);
  })
  // Forget the token. Usage it already synced stays for reports.
  .delete("/:provider/connection", async (c) => {
    const provider = c.req.param("provider");
    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    // A key "Connect with Groundbox" made ends at Groundbox too; a pasted one is left alone.
    if (provider === "groundbox") await revokeSignInKey(c.env, c.var.db, c.var.workspace.id);
    const { view, removed } = await disconnectProvider(c.var.db, c.var.workspace.id, provider);
    await connectionChanged(c, provider, removed ? "removed" : null);
    return c.json(view);
  })
  .get("/", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const window = requireWindow(query, RANGE);
    // The Providers page's minutes chart sends ?origin= (and ?per=hour or ?per=week for hourly or weekly bars); the
    // Runners page only reads the totals.
    const buckets =
      query.origin === undefined ? null : chartBuckets(window, query.origin, query.per);
    return c.json(await providersOverview(c.var.db, c.var.workspace.id, window, buckets));
  })
  // A provider page's charts (src/reports/provider-trends.ts), a bar a day from ?origin= (the reader's
  // midnight), or a week past a month.
  .get("/:provider/trends", requireUser, requireWorkspace, async (c) => {
    const provider = c.req.param("provider");
    if (!isCatalogProvider(provider)) throw new AppError("NOT_FOUND");
    const query = c.req.query();
    const window = requireWindow(query, RANGE);
    const buckets = chartBuckets(window, query.origin);
    return c.json(await providerTrends(c.var.db, c.var.workspace.id, provider, window, buckets));
  })
  .get("/:provider", requireUser, requireWorkspace, async (c) => {
    const provider = c.req.param("provider");
    if (!isCatalogProvider(provider)) throw new AppError("NOT_FOUND");
    const window = requireWindow(c.req.query(), RANGE);
    return c.json(await providerReport(c.var.db, c.var.workspace.id, provider, window));
  });
