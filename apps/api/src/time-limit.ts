// Runs `work`, aborting its signal and rejecting after `ms`. The timer is cleared when the work
// ends: a pending timer (such as AbortSignal.timeout's) keeps a Durable Object running.
export async function withTimeLimit<T>(
  ms: number,
  what: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Before the abort, so this error wins over the one the abort gives `work`.
      reject(new Error(`${what} didn't answer within ${Math.round(ms / 1000)}s`));
      // Without a reason: workerd reports a custom one as an uncaught error when it aborts a fetch
      // with a body, which fails the whole invocation even though the caller catches it.
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
