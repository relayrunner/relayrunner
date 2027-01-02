/** Bars sit at slot centers. Lines and areas run from edge to edge, unless there's only one point. */
export function sampleAxis(left: number, right: number, length: number, bars: boolean) {
  const centered = bars || length === 1;
  const step = (right - left) / Math.max(1, centered ? length : length - 1);
  const x = (i: number) => left + (centered ? i + 0.5 : i) * step;
  const indexAt = (pixel: number) => {
    if (!length || step <= 0 || pixel < left || pixel > right) return null;
    const slot = (pixel - left) / step;
    return Math.min(length - 1, centered ? Math.floor(slot) : Math.round(slot));
  };
  return { x, step, indexAt };
}

// A thousandth of a pixel keeps the SVG paths short even at fractional widths.
const rounded = (v: number) => Math.round(v * 1000) / 1000;
const point = (x: number, y: number) => `${rounded(x)},${rounded(y)}`;

/** The measured line, the gaps that can be drawn dashed, and points that need a dot of their own. */
export function linePaths(
  values: (number | null)[],
  x: (i: number) => number,
  y: (v: number) => number,
) {
  let line = "";
  let gaps = "";
  let last = "";
  const dots = [];
  for (const [i, value] of values.entries()) {
    if (value == null) continue;
    const here = point(x(i), y(value));
    if (values[i - 1] == null) {
      line += "M" + here;
      if (last) gaps += `M${last}L${here}`;
      if (values[i + 1] == null) dots.push({ cx: x(i), cy: y(value) });
    } else line += "L" + here;
    last = here;
  }
  return { line, gaps, dots };
}

/**
 * A smooth boundary of a stacked area. Each point is one bar apart, so its tangent is just a
 * change in height per bar. Steffen's monotone interpolation keeps each segment between its two
 * samples, flattening the curve where it changes direction.
 */
export function monotone(x: (index: number) => number, heights: number[]) {
  const last = heights.length - 1;
  if (last < 0) return "";
  let path = point(x(0), heights[0]!);
  if (last === 0) return path;
  if (last === 1) return path + "L" + point(x(1), heights[1]!);
  const delta = (i: number) => heights[i + 1]! - heights[i]!;
  const tangent = (i: number) => {
    const a = delta(i - 1);
    const b = delta(i);
    return (Math.sign(a) + Math.sign(b)) * Math.min(Math.abs(a), Math.abs(b), Math.abs(a + b) / 4);
  };
  const dx = (x(1) - x(0)) / 3;
  let slope = (3 * delta(0) - tangent(1)) / 2;
  for (let i = 1; i <= last; i++) {
    const next = i === last ? (3 * delta(i - 1) - slope) / 2 : tangent(i);
    const a = point(x(i - 1) + dx, heights[i - 1]! + slope / 3);
    const b = point(x(i) - dx, heights[i]! - next / 3);
    path += `C${a} ${b} ${point(x(i), heights[i]!)}`;
    slope = next;
  }
  return path;
}
