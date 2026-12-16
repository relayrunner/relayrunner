// The result of each rule, and how a run prints them.
import { DOCS } from "./contract.ts";

export type Outcome = "pass" | "fail" | "warn" | "skip";

export interface RuleResult {
  id: string;
  title: string;
  outcome: Outcome;
  detail?: string;
  /** The docs section the rule comes from. */
  doc: string;
}

/** Thrown inside a rule to end it with something other than a pass. */
export class Verdict extends Error {
  readonly outcome: Exclude<Outcome, "pass">;

  constructor(outcome: Exclude<Outcome, "pass">, message: string) {
    super(message);
    this.outcome = outcome;
  }
}
export const fail = (message: string): never => {
  throw new Verdict("fail", message);
};
export const warn = (message: string): never => {
  throw new Verdict("warn", message);
};
export const skip = (message: string): never => {
  throw new Verdict("skip", message);
};

export interface Report {
  base: string;
  results: RuleResult[];
  /** Every lease the run created, so a provider can find them in its own records. */
  leases: string[];
}

const MARK: Record<Outcome, string> = { pass: "✓", fail: "✗", warn: "!", skip: "-" };

export function formatReport(report: Report, color = false): string {
  const paint = (code: number, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const tone: Record<Outcome, number> = { pass: 32, fail: 31, warn: 33, skip: 90 };
  const lines = [`RelayRunner Provider API v1 check · ${report.base}`, ""];
  for (const r of report.results) {
    const head = `${paint(tone[r.outcome], MARK[r.outcome])} ${r.id.padEnd(4)} ${r.title}`;
    lines.push(
      r.detail
        ? `${head}\n       ${r.detail}${r.outcome === "fail" ? `\n       ${DOCS}#${r.doc}` : ""}`
        : head,
    );
  }
  const count = (o: Outcome) => report.results.filter((r) => r.outcome === o).length;
  lines.push(
    "",
    `${count("pass")} passed · ${count("fail")} failed · ${count("warn")} warnings · ${count("skip")} skipped`,
  );
  if (report.leases.length) lines.push(`Leases used: ${report.leases.join(", ")}`);
  return lines.join("\n");
}

export const failed = (report: Report) => report.results.some((r) => r.outcome === "fail");
