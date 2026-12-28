// Runs `work`, aborting its signal and rejecting after `ms`. The timer is cleared when the work
// ends: a pending timer (such as AbortSignal.timeout's) keeps a Durable Object running.
export async function withTimeLimit<T>(
  ms: number,
  what: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timedOut = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason)),
  );
  const timer = setTimeout(
    () => controller.abort(new Error(`${what} didn't answer within ${Math.round(ms / 1000)}s`)),
    ms,
  );
  try {
    return await Promise.race([work(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
