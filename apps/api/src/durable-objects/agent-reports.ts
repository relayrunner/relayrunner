import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";

/** Reports one agent connection loads at once. The rest wait their turn. */
export const AGENT_REPORTS_AT_ONCE = 2;
/**
 * After a report, its turn rests for this many times as long as the report took. D1 also turns queries
 * away once a database has used too much CPU and memory within 10 seconds, so heavy reports one after
 * another are as bad as many at once.
 */
export const AGENT_REPORT_REST = 2;
/** The longest a turn rests. */
export const AGENT_REPORT_REST_MAX_MS = 10_000;
/** The days its reports can cover between them in a minute: 20 month-long reports. */
export const AGENT_REPORT_DAYS_PER_MINUTE = 600;
/** How long a report waits for its turn before the agent is told to try again. */
export const AGENT_REPORT_WAIT_MS = 30_000;
/** The longest a report keeps its turn, in case its end is never heard. None takes this long. */
export const AGENT_REPORT_MAX_MS = 60_000;

/** How a report's turn went: it ran, its turn never came, or the minute's days were used up. */
export type AgentReportTurn = "ran" | "busy" | "days-used";

type Minute = { endsAt: number; days: number };

/**
 * One per user and agent grant: the turns its reports take, and the days they cover. An agent can ask
 * for dozens of reports in the same second, each reading weeks of jobs, and D1, which runs one query
 * at a time, then turns away whoever is waiting. Cloudflare's weighted rate limits can't count the days:
 * on staging they let about eight times the limit through, as their counts lag. The minute's days are
 * stored, since an idle object loses its memory within seconds. Turns aren't: a report holds its own
 * for as long as its request runs, which keeps the object in memory.
 */
export class AgentReports extends DurableObject<Env> {
  #running = 0;
  #waiting: (() => void)[] = [];
  #minute: Minute = { endsAt: 0, days: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.#minute = (await ctx.storage.get<Minute>("minute")) ?? this.#minute;
    });
  }

  /**
   * Calls `report`, which covers `days`, once it's this one's turn, and keeps the turn until it ends
   * and has rested. The answer doesn't wait for the rest.
   * `report` is the caller's own function, called over RPC, so it fails, and gives the turn and the
   * days back, when the caller has gone away.
   */
  async take(days: number, report: () => Promise<void>): Promise<AgentReportTurn> {
    if (this.#daysUsed()) return "days-used";
    if (!(await this.#turn())) return "busy";
    // Those ahead of it may have used the days up.
    if (this.#daysUsed()) {
      this.#passTurn();
      return "days-used";
    }
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const minute = this.#minute;
      this.#count(minute, days);
      const longest = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, AGENT_REPORT_MAX_MS);
      });
      const running = report().catch((error: unknown) => {
        this.#count(minute, -days);
        throw error;
      });
      await Promise.race([running, longest]);
    } finally {
      clearTimeout(timer);
      const rest = (Date.now() - startedAt) * AGENT_REPORT_REST;
      setTimeout(() => this.#passTurn(), Math.min(rest, AGENT_REPORT_REST_MAX_MS));
    }
    return "ran";
  }

  /** Gives a turn to the next one waiting, or back. */
  #passTurn() {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#running -= 1;
  }

  #count(minute: Minute, days: number) {
    minute.days += days;
    if (minute === this.#minute) void this.ctx.storage.put("minute", minute);
  }

  /** Whether this minute's days are gone. A long report can pass the limit, and the next waits. */
  #daysUsed() {
    const now = Date.now();
    if (now >= this.#minute.endsAt) this.#minute = { endsAt: now + 60_000, days: 0 };
    return this.#minute.days >= AGENT_REPORT_DAYS_PER_MINUTE;
  }

  #turn(): Promise<boolean> {
    if (this.#running < AGENT_REPORTS_AT_ONCE) {
      this.#running += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const go = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.#waiting = this.#waiting.filter((each) => each !== go);
        resolve(false);
      }, AGENT_REPORT_WAIT_MS);
      this.#waiting.push(go);
    });
  }
}
