export class ConcurrencyLimiter {
  constructor(maxInFlightPerRoute = 4) {
    this.maxInFlightPerRoute = maxInFlightPerRoute;
    this.inFlight = new Map();
  }

  activeCount(routeKey) {
    return this.inFlight.get(routeKey) ?? 0;
  }

  async execute(routeKey, taskFn) {
    const current = this.activeCount(routeKey);
    if (current >= this.maxInFlightPerRoute) {
      const error = new Error(`Route ${routeKey} exceeded concurrency limit (${this.maxInFlightPerRoute})`);
      error.status = 429;
      throw error;
    }
    this.inFlight.set(routeKey, current + 1);
    try {
      return await taskFn();
    } finally {
      const updated = (this.inFlight.get(routeKey) ?? 1) - 1;
      if (updated <= 0) {
        this.inFlight.delete(routeKey);
      } else {
        this.inFlight.set(routeKey, updated);
      }
    }
  }
}
