// The Speed cell of the /integrations table, shared by the page and its platform switcher script.

export interface SpeedCell {
  /** GitHub's build time over this runner's, for sorting. */
  speed: number;
  /** "2.6×" */
  text: string;
  /** "faster", "slower", "same" or, for GitHub, "baseline". */
  word: string;
  /** What the number is based on, for the hover. */
  title: string;
  /** The bar's fill, as a share of the fastest runner on the platform. */
  fill: number;
  /** Where GitHub's speed sits on the same bar. */
  base: number;
}

const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The cell's HTML: a bar against GitHub's speed and "2.6×", or why there's no number. */
export function speedCellHtml(cell: SpeedCell | undefined, platform: string): string {
  if (!cell) {
    const why = platform === "windows" ? "No Windows data" : "Not benchmarked";
    return `<span class="int-speed-none">${why}</span>`;
  }
  const bar = `<i class="int-speed-bar" style="--fill:${cell.fill.toFixed(3)};--base:${cell.base.toFixed(3)}"></i>`;
  return `<span class="int-speed-${cell.word}" title="${escape(cell.title)}">${bar}<b>${cell.text}</b></span>`;
}
