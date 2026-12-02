// Attributes the chart image reads, kept apart from the button and the capture code so a control
// can be marked without loading either.

/** Leaves a control, such as a picker, out of a chart's shared image. */
export const SHARE_HIDE = { "data-share-hide": "" } as const;
export const SHARE_HIDDEN = "[data-share-hide]";

/** Marks a card that ShareChart copies or downloads whole: title, stats, chart and legend. */
export const CHART_CARD = { "data-chart-card": "" } as const;
export const CHART_CARDS = "[data-chart-card]";
