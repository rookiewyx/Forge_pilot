const SENSITIVE_KEY_PATTERN = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|client[_-]?secret|password|access[_-]?token|refresh[_-]?token)$/i;

export function maskSecretValue(raw) {
  const str = String(raw);
  if (str.length <= 8) return "[REDACTED]";
  return `${str.slice(0, 3)}***[REDACTED]`;
}

export function redactAuditPayload(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditPayload(item));
  }
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = maskSecretValue(entry);
    } else {
      output[key] = redactAuditPayload(entry);
    }
  }
  return output;
}
