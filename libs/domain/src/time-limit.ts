/** Stops waiting when the time is over, also for work that does not listen to the signal. */
export async function withTimeLimit<T>(
  limitMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const { promise: timeIsOver, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new Error(`Not done after ${String(limitMs)} ms`);
    reject(error);
    controller.abort(error);
  }, limitMs);
  try {
    return await Promise.race([work(controller.signal), timeIsOver]);
  } finally {
    clearTimeout(timer);
  }
}
