// What a provider offers in a few words, for the line under its name: what it costs, what's free, how
// much runs at once and on what.
import { type CatalogRow, limitLines, providerPlans } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";

const SYSTEMS: Record<CatalogRow["platform"], string> = {
  linux: "Linux",
  arm: "Arm",
  windows: "Windows",
  "windows-arm": "Windows Arm",
  macos: "macOS",
  gpu: "GPU",
};

/** The cheapest plan that isn't a trial says what's free and how much runs at once. */
export function providerHighlights(provider: string, catalog: CatalogRow[]): string[] {
  const plan = providerPlans(provider)?.plans.find((p) => !p.trial);
  const prices = catalog.flatMap((row) => row.runners.flatMap((runner) => runner.usd ?? []));
  const free = plan?.feeUsd === 0 && !/^(None|Custom)$/.test(plan.included) && plan.included;
  return [
    prices.length > 0 && `From ${minuteText(Math.min(...prices))} a minute`,
    // "3,000 min a month" reads as "3,000 free minutes a month".
    free &&
      free
        .replace(/^([\d,]+)((?: \w+)?) min\b/, "$1 free$2 minutes")
        .replace(/\bmin\b/, "minutes")
        .replace(/, up to .*/, ""),
    !!plan?.feeUsd && `Plans from $${plan.feeUsd.toLocaleString("en-US")} a month`,
    // Without what raises it, such as "(512 after a $5,000 top-up)".
    plan &&
      limitLines(plan)
        .find((line) => line.includes("at once"))
        ?.replace(/ \(.*\)$/, ""),
    [...new Set(catalog.map((row) => SYSTEMS[row.platform]))].join(", "),
  ].filter((fact): fact is string => !!fact);
}
