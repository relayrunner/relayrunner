// Shared everystate helpers for the spec checks. CI runs these with `pnpm test`.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const everystate = (await import(
  createRequire(import.meta.url).resolve("everystate")
)) as typeof import("everystate");

let ready: Promise<unknown> | undefined;
export const initEverystate = () => (ready ??= everystate.init());

export const readSpec = (from: string, file: string) => readFileSync(new URL(file, from), "utf8");

export async function checkSpec(opts: {
  root: string;
  modules: Record<string, string>;
  config: string;
}) {
  await initEverystate();
  return everystate.check({
    root: opts.root,
    modules: opts.modules,
    config: opts.config,
  }).result;
}

export function formatTrace(result: {
  message?: string;
  trace?: { action: { name: string } | null; state: string[] }[];
}) {
  if (!result.trace?.length) return result.message ?? "";
  return result.trace
    .map((step, i) => {
      const action = step.action?.name ?? "Initial";
      return `State ${i + 1}: <${action}> ${step.state.join(", ")}`;
    })
    .join("\n");
}
