// A pool has one GitHub dispatch label even at zero workers. Keep it distinct from
// rr-pool-<8 hex>, which the Router adds to individual GitHub runners.
export const poolLabel = (id: string) => `rr-scale-${id}`;

export function poolIdFromLabel(label: string) {
  return /^rr-scale-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(
    label.toLowerCase(),
  )?.[1];
}
