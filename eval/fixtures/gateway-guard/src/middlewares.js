export function normalizeHeaderMap(rawHeaders = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    normalized[key.toLowerCase()] = String(value).trim();
  }
  return normalized;
}

export function createPublicPipeline(config) {
  return function handlePublic(req) {
    const headers = normalizeHeaderMap(req.headers);
    const token = headers["x-gateway-token"];
    if (!token) {
      return { allowed: true, tier: "public", principal: "anonymous", quotaWeight: 1 };
    }
    if (!token.startsWith(config.publicPrefix)) {
      return { allowed: false, status: 401, reason: "invalid_token_prefix" };
    }
    return { allowed: true, tier: "public", principal: token, quotaWeight: 1 };
  };
}

export function createInternalPipeline(config) {
  return function handleInternal(req) {
    const headers = normalizeHeaderMap(req.headers);
    const token = headers["x-gateway-token"];
    if (!token) {
      return { allowed: false, status: 401, reason: "missing_token" };
    }
    if (!token.startsWith(config.internalPrefix)) {
      return { allowed: false, status: 401, reason: "invalid_token_prefix" };
    }
    return { allowed: true, tier: "internal", principal: token, quotaWeight: 0 };
  };
}

export function createPartnerPipeline(config) {
  return function handlePartner(req) {
    const headers = normalizeHeaderMap(req.headers);
    const bearerMatch = headers.authorization?.match(/^Bearer\s+(\S+)$/i);
    const token = headers["x-gateway-token"] || (bearerMatch ? bearerMatch[1] : undefined);
    if (!token) {
      return { allowed: false, status: 401, reason: "missing_token" };
    }
    if (!token.startsWith(config.partnerPrefix)) {
      return { allowed: false, status: 401, reason: "invalid_token_prefix" };
    }
    const partnerId = headers["x-partner-id"];
    if (!partnerId || !config.allowedPartners.includes(partnerId)) {
      return { allowed: false, status: 403, reason: "partner_not_authorized" };
    }
    return { allowed: true, tier: "partner", principal: `${partnerId}:${token}`, quotaWeight: 2 };
  };
}

export function createAdminPipeline(config) {
  return function handleAdmin(req) {
    const headers = normalizeHeaderMap(req.headers);
    const token = headers["x-gateway-token"];
    if (!token) {
      return { allowed: false, status: 401, reason: "missing_token" };
    }
    if (!token.startsWith(config.adminPrefix)) {
      return { allowed: false, status: 401, reason: "invalid_token_prefix" };
    }
    if (headers["x-mfa-verified"] !== "true") {
      return { allowed: false, status: 403, reason: "mfa_required" };
    }
    return { allowed: true, tier: "admin", principal: token, quotaWeight: 0 };
  };
}
