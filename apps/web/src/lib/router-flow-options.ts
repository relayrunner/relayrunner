// The flow chart's choices, which the Usage route reads from its URL. Apart from the chart's layout
// (router-flow.ts), since every page's first load carries what a route file imports.

/** What the chart sizes its ribbons by. */
export const FLOW_MEASURES = ["jobs", "minutes", "cost"] as const;
export type FlowMeasure = (typeof FLOW_MEASURES)[number];

/** What the last column groups by. */
export const FLOW_RAN_ON = ["provider", "size"] as const;
export type FlowRanOn = (typeof FLOW_RAN_ON)[number];
