/**
 * How a provider did beside GitHub: "2.1×" and "faster". `ratio` is how many times less time or
 * money it took than GitHub, so under 1 is worse.
 */
export function scoreText(ratio: number, cost: boolean) {
  const times = Math.max(ratio, 1 / ratio);
  // Closer than this is noise between two days.
  if (times < 1.05) return { number: "Same", word: "as GitHub", better: false };
  const better = ratio > 1;
  const word = cost ? (better ? "cheaper" : "more") : better ? "faster" : "slower";
  return { number: `${times >= 10 ? Math.round(times) : times.toFixed(1)}×`, word, better };
}
