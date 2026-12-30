/** The first `max` rows of a long answer, and how many that leaves out. */
export const firstOf = <T>(rows: T[], max: number) => ({
  rows: rows.slice(0, max),
  leftOut: Math.max(0, rows.length - max),
});
