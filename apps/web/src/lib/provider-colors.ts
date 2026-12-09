import { seriesColor } from "@/components/stacked-bars";

// Brand colors for charts split by provider, after the site's provider cards
// (apps/site/src/lib/strengths.ts). Own machines keep RelayRunner's green and GitHub is its grey.
const BRAND_COLORS: Record<string, string> = {
  machine: "var(--rr-go)",
  github: "#8b949e",
  blacksmith: "#eef046",
  boat: "#8f9cff",
  celesto: "#ff7a59",
  checklane: "#d6f04a",
  groundbox: "#f0905a",
  luxor: "#f7c548",
  modal: "#62de61",
  namespace: "#8ea2ff",
  runloft: "#ef7a46",
  ubicloud: "#ff7a3d",
  warpbuild: "#3fcf7a",
};

/**
 * A color for each provider, in the order given: its brand color, or the next of the dashboard's
 * series colors for a provider without one.
 */
export function providerColors(providers: string[]): Map<string, string> {
  let next = 0;
  return new Map(providers.map((p) => [p, BRAND_COLORS[p] ?? seriesColor(next++)]));
}
