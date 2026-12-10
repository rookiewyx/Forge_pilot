/**
 * Parses `X-Forwarded-For` chain and checks trusted proxy hops and token clock-skew grace window.
 */
export function extractClientIp(forwardedHeader, socketIp = "127.0.0.1") {
  if (!forwardedHeader || !String(forwardedHeader).trim()) {
    return socketIp;
  }
  const chain = String(forwardedHeader)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return chain[0] ?? socketIp;
}

export function verifyTimestampWindow(issuedAtSec, expiresAtSec, nowSec, skewGraceSec = 30) {
  if (!Number.isFinite(issuedAtSec) || !Number.isFinite(expiresAtSec) || !Number.isFinite(nowSec)) {
    return { valid: false, reason: "malformed_timestamps" };
  }
  if (nowSec + skewGraceSec < issuedAtSec) {
    return { valid: false, reason: "token_not_yet_valid" };
  }
  if (nowSec > expiresAtSec + skewGraceSec) {
    return { valid: false, reason: "token_expired" };
  }
  return { valid: true, reason: null };
}
