// A step in words, for the Activity log. Apart from core.ts, which the dashboard's first load includes.
import {
  isOneTimeLimit,
  isPastFreeLimit,
  isStrictLimit,
  machineStepLabel,
  maxWaitOf,
} from "./core.ts";
import { maxRunningOf, runningText } from "./running.ts";
import type { RunnerStep } from "./schema.ts";

/**
 * A step's cap, without its quota: "When available", "While under 80%", "While under 1,500 min",
 * "While under $100/mo", "While under $5/mo past the free minutes",
 * "While under $10 total" (a one-time limit), "No cap".
 */
function ruleText(step: RunnerStep) {
  if (step.key === "machine") return "When available";
  if ("limit" in step && step.limit) {
    const { percent, minutes } = step.limit;
    return `While under ${minutes ? `${minutes.toLocaleString("en-US")} min` : `${percent}%`}`;
  }
  if ("spendLimit" in step && step.spendLimit)
    return `While under $${step.spendLimit.usd.toLocaleString("en-US")}${isOneTimeLimit(step) ? " total" : "/mo"}${isPastFreeLimit(step) ? " past the free minutes" : ""}`;
  return "No cap";
}

/** A step's cap and other settings, each in words: "while under 80%", "turned off". Empty without any. */
export function stepNotes(step: RunnerStep): string[] {
  const limited = ("limit" in step && step.limit) || ("spendLimit" in step && step.spendLimit);
  const maxWait = maxWaitOf(step);
  const running = maxRunningOf(step);
  return [
    ...(limited ? [ruleText(step).toLowerCase()] : []),
    ...(isStrictLimit(step) ? ["skipped while usage is unknown"] : []),
    ...(running ? [`up to ${runningText(running.limit, running.unit)} at once`] : []),
    ...(maxWait ? [`skipped when jobs wait over ${maxWait} min`] : []),
    ...(step.skipped ? ["turned off"] : []),
  ];
}

/** One step, with its cap as the Router page words it: "GitHub-hosted (while under 80%)". */
export function stepText(step: RunnerStep) {
  const label = machineStepLabel(step);
  const notes = stepNotes(step);
  return notes.length ? `${label} (${notes.join(", ")})` : label;
}
