import { createMiddleware } from "hono/factory";
import { AppError } from "@relayrunner/errors";
import type { AppEnv } from "../app.ts";
import { agentKey, isAgentReport } from "../auth/agent-auth.ts";
import { log } from "../log.ts";
import { parseWindow, windowDays } from "../reports/report-window.ts";
import { JOB_TIMING_RETENTION_DAYS } from "../time.ts";

// What a report counts as when its URL names no range. Most default to 14 or 30 days.
const DEFAULT_REPORT_DAYS = 30;

const REFUSED = {
  busy: {
    message: "Too many reports at once. Ask for fewer at a time, and try again in 10 seconds.",
    retryAfter: 10,
  },
  "days-used": {
    message:
      "These reports cover too many days for one minute. Ask for shorter ranges or fewer reports, and try again in 60 seconds.",
    retryAfter: 60,
  },
};

/** How many days a report covers, from its URL. One whose range its route will turn down counts as 1. */
function reportDays(query: Record<string, string>) {
  const range = { maxDays: JOB_TIMING_RETENTION_DAYS, defaultDays: DEFAULT_REPORT_DAYS };
  const window = parseWindow(query, range);
  return window ? windowDays(window) : 1;
}

/**
 * Keeps an agent's reports (isAgentReport) from overloading D1: AgentReports runs them a few at a time
 * with a pause after each, and caps the days they cover in a minute, so a long range costs more than a
 * short one. The dashboard and an agent's other calls skip both. If the object keeps failing, the
 * report runs anyway.
 */
export const agentReportLimits = createMiddleware<AppEnv>(async (c, next) => {
  const { agent, user } = c.var;
  const turns = c.env.AGENT_REPORTS;
  if (!agent || !user || !turns || !isAgentReport(new URL(c.req.url).pathname)) return next();

  const done = Promise.withResolvers<void>();
  const started = Promise.withResolvers<"ran">();
  let running = false;
  const ask = () =>
    turns
      .getByName(agentKey(user.id, agent))
      // The report runs here, in its own request, and the turn lasts until `done`.
      .take(reportDays(c.req.query()), () => {
        running = true;
        started.resolve("ran");
        return done.promise;
      });
  const turn = ask()
    // A deploy resets the object. The reports waiting then queue again, rather than all run at once.
    .catch(() => (running ? "ran" : ask()))
    .catch((error: unknown) => {
      log.warn("agent.report_turn_failed", "agent report ran without a turn", { error });
      return "ran" as const;
    });
  try {
    const outcome = await Promise.race([started.promise, turn]);
    if (outcome !== "ran") throw new AppError("RATE_LIMITED", REFUSED[outcome]);
    await next();
  } finally {
    done.resolve();
  }
});
