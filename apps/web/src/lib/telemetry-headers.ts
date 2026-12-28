// The header rows of the Settings → Telemetry form, and what a save sends for them.
import type { HeaderInput, SavedHeader } from "./telemetry.ts";

// A header row, with the saved header it came from. A saved secret may leave its value blank to
// keep it.
export type HeaderRow = { name: string; value: string; secret: boolean; saved?: SavedHeader };

export const newRow = (name = ""): HeaderRow => ({ name, value: "", secret: true });

// An API deployed before this page leaves the job log headers out.
export const savedRows = (headers: SavedHeader[] = []): HeaderRow[] =>
  headers.map((saved) => ({
    name: saved.name,
    value: saved.value ?? "",
    secret: saved.value === undefined,
    saved,
  }));

/**
 * The rows with a name, as the API takes them. Only what changed goes out, so a page left open
 * doesn't undo someone else's save. A new host needs every value.
 */
export const toInput = (rows: HeaderRow[], sameHost: boolean): HeaderInput[] =>
  rows
    .filter((h) => h.name.trim())
    .map(({ name, value: typed, secret, saved }) => {
      const value = typed.trim();
      const kept = sameHost && saved && (!value || value === saved.value);
      if (kept)
        return {
          name: name.trim(),
          ...(secret !== (saved.value === undefined) && { secret }),
        };
      return { name: name.trim(), secret, ...(value && { value }) };
    });
