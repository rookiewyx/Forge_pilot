function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes `operation` once plus up to `maxRetries` retry attempts on failure.
 * For `maxRetries = 3`, total attempts on persistent failure must be 4 (1 initial + 3 retries).
 */
export async function runWithExponentialRetry(operation, {
  maxRetries = 0,
  baseDelayMs = 5,
  signal,
} = {}) {
  let attempt = 0;
  while (true) {
    signal?.throwIfAborted?.();
    try {
      return await operation(attempt);
    } catch (error) {
      if (signal?.aborted || attempt >= maxRetries) {
        throw error;
      }
      const delay = baseDelayMs * (2 ** attempt);
      attempt += 1;
      await sleep(delay, signal);
    }
  }
}
