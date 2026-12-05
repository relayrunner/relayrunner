/**
 * Compares the rows a rollup worked out with the ones it stored last time, so it writes only what
 * changed rather than deleting and inserting them all again: D1 bills every row written, and its
 * indexes' rows too. `changed` holds the rows that are new or differ in any compared field, `gone`
 * the stored rows whose key no longer comes up.
 */
export function changedRows<T extends object>(
  stored: T[],
  found: T[],
  key: (row: T) => string,
  fields: (keyof T)[],
) {
  const before = new Map(stored.map((row) => [key(row), row]));
  const changed = found.filter((row) => {
    const id = key(row);
    const was = before.get(id);
    before.delete(id);
    return !was || fields.some((field) => was[field] !== row[field]);
  });
  return { changed, gone: [...before.values()] };
}
