// How long a runner that isn't starting jobs is left out before a trial job goes to it.

// The first wait before a trial job, doubled after each failed trial up to MAX_BACKOFF_MS.
export const FIRST_BACKOFF_MS = 10 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
// A trial job with no outcome after this long (cancelled before GitHub queued it, say) lets
// another one through.
export const TRIAL_TIMEOUT_MS = 30 * 60_000;

/** Whether a tripped runner may take its trial job: its timer ran out, and no trial is out. */
export const trialDue = (
  state: { retryAt: number; trialAt: number | null },
  now: number,
): boolean =>
  now >= state.retryAt && (state.trialAt === null || now - state.trialAt >= TRIAL_TIMEOUT_MS);
