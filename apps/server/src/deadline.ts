// A provider that ignores AbortSignal must not hold a queue slot indefinitely.
export async function withDeadline<T>(cancel: AbortSignal, timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  let abort!: () => void;
  const stop = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([fn(signal), stop]); }
  finally { signal.removeEventListener("abort", abort); }
}
