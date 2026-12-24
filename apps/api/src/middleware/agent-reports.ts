import { createMiddleware } from "hono/factory";
import { AppError } from "@relayrunner/errors";
import type { AppEnv } from "../app.ts";
import { agentKey, isAgentReport } from "../auth/agent-auth.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { parseWindow, windowDays } from "../reports/report-window.ts";
import { JOB_TIMING_RETENTION_DAYS } from "../time.ts";

// What a report counts as when its URL names no range. Most default to 14 or 30 days.
const DEFAULT_REPORT_DAYS = 30;

/** How many days a report covers, from its URL. One whose range its route will turn down counts as 1. */
function reportDays(query: Record<string, string>) {
  const range = { maxDays: JOB_TIMING_RETENTION_DAYS, defaultDays: DEFAULT_REPORT_DAYS };
  const window = parseWindow(query, range);
  return window ? windowDays(window) : 1;
}

/** Waits for a report's turn (AgentReports). Answers the function that gives it back. */
async function takeTurn(turns: NonNullable<Env["AGENT_REPORTS"]>, key: string) {
  const done = Promise.withResolvers<void>();
  const started = Promise.withResolvers<true>();
  const turn = turns
    .getByName(key)
    // The report runs in its own request, and the turn lasts until `done`.
    .take(() => {
      started.resolve(true);
      return done.promise;
    })
    .catch((error: unknown) => {
      log.warn("agent.report_turn_failed", "agent report ran without a turn", { error });
      return true;
    });
  if (!(await Promise.race([started.promise, turn]))) {
    throw new AppError("RATE_LIMITED", {
      message: "Too many reports at once. Ask for fewer at a time, and try again in 10 seconds.",
      retryAfter: 10,
    });
  }
  return done.resolve;
}

/**
 * Keeps an agent's reports (isAgentReport) from filling D1's queue, in two ways. AgentReports runs them
 * a few at a time. AGENT_REPORT_DAYS caps the days they cover in a minute, so a long range costs more
 * than a short one, but its counts lag, so a burst would slip past it alone. The dashboard and an
 * agent's other calls skip both. If the turns themselves fail, the report runs anyway.
 */
export const agentReportLimits = createMiddleware<AppEnv>(async (c, next) => {
  const { agent, user } = c.var;
  if (!agent || !user || !isAgentReport(new URL(c.req.url).pathname)) return next();

  const key = agentKey(user.id, agent);
  const giveBack = c.env.AGENT_REPORTS && (await takeTurn(c.env.AGENT_REPORTS, key));
  try {
    // Counted once it has its turn, so a report that never ran costs nothing.
    const days = await c.env.AGENT_REPORT_DAYS?.limit({ key, delta: reportDays(c.req.query()) });
    if (days && !days.success) {
      throw new AppError("RATE_LIMITED", {
        message:
          "These reports cover too many days for one minute. Ask for shorter ranges or fewer reports, and try again in 60 seconds.",
        retryAfter: 60,
      });
    }
    await next();
  } finally {
    giveBack?.();
  }
});
