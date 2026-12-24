import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";

/** Reports one agent connection loads at once. The rest wait their turn. */
export const AGENT_REPORTS_AT_ONCE = 4;
/** How long a report waits for its turn before the agent is told to try again. */
export const AGENT_REPORT_WAIT_MS = 30_000;
/** The longest a report keeps its turn, in case its end is never heard. None takes this long. */
export const AGENT_REPORT_MAX_MS = 60_000;

/**
 * One per user and agent grant: the turns its reports take. An agent can ask for dozens of reports in
 * the same second, each reading weeks of jobs, and D1, which runs one query at a time, then turns
 * away whoever is waiting. Turns are kept in memory only: a report holds its own for as long as its
 * request runs.
 */
export class AgentReports extends DurableObject<Env> {
  #running = 0;
  #waiting: (() => void)[] = [];

  /**
   * Calls `report` once it's this one's turn, and keeps the turn until it ends. False when its turn
   * never came. `report` is the caller's own function, called over RPC, so it also ends, and gives
   * the turn back, when the caller goes away.
   */
  async take(report: () => Promise<void>): Promise<boolean> {
    if (!(await this.#turn())) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const longest = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AGENT_REPORT_MAX_MS);
    });
    try {
      await Promise.race([report(), longest]);
    } finally {
      clearTimeout(timer);
      // The turn goes straight to the next one waiting.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
    return true;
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
