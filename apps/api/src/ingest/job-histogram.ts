/**
 * Histograms of job run and wait times for the job rollup (src/ingest/job-rollup.ts): jobs counted
 * per bucket of JOB_HISTOGRAM_EDGES, kept as `{ bucketIndex: jobs }` with only non-empty buckets.
 * Two histograms add up bucket by bucket, so any set of rollup rows gives one histogram for the
 * whole set, and a percentile read from it is off by at most half a bucket.
 *
 * Buckets grow about 10% at a time, in equal steps between ANCHORS. The anchors are the thresholds
 * reports count exactly (WAIT_BUCKETS, the usage report's lengths), so "jobs under a minute" is a
 * sum of whole buckets. Rows store bucket indexes: never reorder or change the edges, only add
 * anchors past the last one.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// Anchor edges, and the buckets between each one and the next.
const ANCHORS: [ms: number, steps: number][] = [
  [1 * SECOND, 24],
  [10 * SECOND, 12],
  [30 * SECOND, 7],
  [1 * MINUTE, 7],
  [2 * MINUTE, 10],
  [5 * MINUTE, 7],
  [10 * MINUTE, 4],
  [15 * MINUTE, 7],
  [30 * MINUTE, 7],
  [1 * HOUR, 7],
  [2 * HOUR, 7],
  [4 * HOUR, 4],
  [6 * HOUR, 7],
  [12 * HOUR, 7],
  [24 * HOUR, 0],
];

function edges() {
  const out: number[] = [];
  for (let i = 0; i < ANCHORS.length; i += 1) {
    const [from, steps] = ANCHORS[i]!;
    out.push(from);
    const to = ANCHORS[i + 1]?.[0];
    if (to === undefined) break;
    for (let step = 1; step < steps; step += 1)
      out.push(Math.round(from * (to / from) ** (step / steps)));
  }
  return out;
}

/**
 * Bucket i holds times from edge i - 1 up to, not including, edge i. Bucket 0 is under the first
 * edge (1s), and the last bucket is the last edge (24h) and over.
 */
export const JOB_HISTOGRAM_EDGES: readonly number[] = edges();

export type Histogram = Record<number, number>;

/** The bucket a time in ms lands in. */
export function histogramBucket(ms: number) {
  let low = 0;
  let high = JOB_HISTOGRAM_EDGES.length;
  // The first edge above ms.
  while (low < high) {
    const mid = (low + high) >> 1;
    if (JOB_HISTOGRAM_EDGES[mid]! > ms) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** Counts times into a histogram. */
export function histogramOf(times: Iterable<number>): Histogram {
  const histogram: Histogram = {};
  for (const ms of times) {
    const bucket = histogramBucket(ms);
    histogram[bucket] = (histogram[bucket] ?? 0) + 1;
  }
  return histogram;
}

/** Adds `from` into `into`, bucket by bucket, and returns `into`. */
export function addHistogram(into: Histogram, from: Histogram): Histogram {
  for (const [bucket, jobs] of Object.entries(from))
    into[Number(bucket)] = (into[Number(bucket)] ?? 0) + jobs;
  return into;
}

// The buckets under `ms`, which must be one of JOB_HISTOGRAM_EDGES' anchors to split none.
const bucketsUnder = (histogram: Histogram, ms: number) =>
  Object.entries(histogram)
    .map(([bucket, jobs]) => [Number(bucket), jobs] as const)
    .filter(([bucket]) => JOB_HISTOGRAM_EDGES[bucket]! <= ms);

/** How many of the jobs took under `ms`, one of ANCHORS. */
export const histogramCount = (histogram: Histogram, ms: number) =>
  bucketsUnder(histogram, ms).reduce((sum, [, jobs]) => sum + jobs, 0);

/** About how long the jobs that took under `ms`, one of ANCHORS, took together. */
export const histogramTime = (histogram: Histogram, ms: number) =>
  bucketsUnder(histogram, ms).reduce((sum, [bucket, jobs]) => sum + jobs * middle(bucket), 0);

// The time a bucket reports: the geometric middle of its edges, half the first edge for bucket 0,
// and the last edge for the last bucket.
function middle(bucket: number) {
  const low = JOB_HISTOGRAM_EDGES[bucket - 1];
  const high = JOB_HISTOGRAM_EDGES[bucket];
  if (low === undefined) return high! / 2;
  if (high === undefined) return low;
  return Math.sqrt(low * high);
}

/**
 * The time in ms at fraction `p` (0.5 for the median) of the jobs, as the middle of the bucket it
 * lands in, or null for an empty histogram.
 */
export function histogramPercentile(histogram: Histogram, p: number): number | null {
  const buckets = Object.entries(histogram)
    .map(([bucket, jobs]) => [Number(bucket), jobs] as const)
    .filter(([, jobs]) => jobs > 0)
    .sort((a, b) => a[0] - b[0]);
  const total = buckets.reduce((sum, [, jobs]) => sum + jobs, 0);
  if (!total) return null;
  // The job at rank ceil(p * total), as the nearest-rank percentile.
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (const [bucket, jobs] of buckets) {
    seen += jobs;
    if (seen >= rank) return middle(bucket);
  }
  return middle(buckets.at(-1)![0]);
}
