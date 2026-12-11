import { SERIES_COLORS } from "@/components/stacked-bars";

// Brand colors for charts split by provider, after the site's provider cards
// (apps/site/src/lib/strengths.ts). Own machines keep RelayRunner's green and GitHub is its grey.
// Providers whose brand is black, or who have none, take a palette color instead.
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

// What the palette's and RelayRunner's own CSS colors are (light theme), to tell when two look alike.
const CSS_HEX: Record<string, string> = {
  "var(--rr-go)": "#3fb950",
  "var(--job-test)": "#2a78d6",
  "var(--job-build)": "#eb6834",
  "var(--job-lint)": "#1baf7a",
  "var(--job-e2e)": "#eda100",
  "var(--job-deploy)": "#e87ba4",
  "var(--job-other)": "#6250d6",
};

const rgb = (color: string) => {
  const hex = (CSS_HEX[color] ?? color).slice(1);
  return [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
};

/** Whether two colors are close enough that neighbouring layers would blur together. */
function alike(a: string, b: string) {
  const [r1, g1, b1] = rgb(a);
  const [r2, g2, b2] = rgb(b);
  return Math.hypot(r1! - r2!, g1! - g2!, b1! - b2!) < 90;
}

/**
 * A color for each provider, in the order given: its brand color, or for a provider without one
 * the next of the dashboard's series colors that doesn't look like a color already in the chart.
 */
export function providerColors(providers: string[]): Map<string, string> {
  const used = providers.map((p) => BRAND_COLORS[p]).filter((c): c is string => !!c);
  const free = SERIES_COLORS.filter((c) => !used.some((u) => alike(c, u)));
  let next = 0;
  return new Map(providers.map((p) => [p, BRAND_COLORS[p] ?? free[next++] ?? "var(--job-none)"]));
}
