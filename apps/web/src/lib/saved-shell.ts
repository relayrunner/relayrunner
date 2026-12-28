// What the route guards last read (the session, the workspace, its flags and the provider catalog),
// kept in this browser so a reload shows the app at once instead of waiting on the API. It only says
// what to draw first: the guards check each copy again in the background (lib/session.ts), and the
// API checks every request on its own. Being signed out clears all but the catalog.

const KEY = "relayrunner:shell";

/** The parts, each saved by the module that reads it. */
type Part = "session" | "workspace" | "flags" | "catalog";
type Saved = { build: string } & Partial<Record<Part, unknown>>;

// The page's script, whose hashed name changes with every build. Another build may expect a
// different shape, so it doesn't read this one's copies.
const build = () =>
  (typeof document !== "undefined" &&
    document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src) ||
  "";

function read(): Saved | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null") as Saved | null;
  } catch {
    return null;
  }
}

/** The copy of `part` this build saved, if any. */
export function savedPart<T>(part: Part): T | undefined {
  const saved = read();
  return saved?.build === build() ? (saved[part] as T | undefined) : undefined;
}

export function savePart(part: Part, value: unknown) {
  // The demo and the dev preview have no account to remember.
  if (import.meta.env.SAMPLE_DATA) return;
  const saved = read();
  write({ ...(saved?.build === build() ? saved : { build: build() }), [part]: value });
}

function write(saved: Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // Storage is blocked or full: the next load waits for the API.
  }
}

/** Whether someone was signed in here on the last visit, whichever build it ran. */
export const hasSavedSession = () => read()?.session !== undefined;

/** Drops what belongs to the signed-in person, and keeps the catalog, which is everyone's. */
export function clearSavedShell() {
  const saved = read();
  if (saved) write({ build: saved.build, catalog: saved.catalog });
}

let onChange: () => void = () => undefined;

/** What to do when a background read finds a saved copy out of date: render again with the new one. */
export function setOnSavedChange(listener: typeof onChange) {
  onChange = listener;
}

/** Tells the app a copy it may have drawn from has changed, when `now` differs from `before`. */
export function noteChange(before: unknown, now: unknown) {
  if (JSON.stringify(before) !== JSON.stringify(now)) onChange();
}
