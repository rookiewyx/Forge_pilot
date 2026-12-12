export interface ReservationQuote {
  /** The server clock at expiry, as Unix seconds. */
  validUntil: number;
}

export function makeReservationQuote(nowMs: number, ttlSeconds: number): ReservationQuote {
  return { validUntil: Math.floor(nowMs / 1000) + ttlSeconds };
}
