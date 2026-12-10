import assert from "node:assert/strict";
import test from "node:test";
import { ConcurrencyLimiter } from "../src/concurrency-limiter.js";
import { createAdminPipeline, createPartnerPipeline } from "../src/middlewares.js";
import { resolveRolePermissions } from "../src/rbac.js";
import { redactAuditPayload } from "../src/redactor.js";
import { GatewayRouter } from "../src/router.js";
import { verifyTimestampWindow } from "../src/windows-policy.js";

test("router prefers static routes over dynamic parameter routes", () => {
  const router = new GatewayRouter();
  router.register("GET", "/users/:id", "getUserById");
  router.register("GET", "/users/profile", "getCurrentProfile");
  assert.equal(router.match("GET", "/users/profile")?.handlerName, "getCurrentProfile");
  assert.equal(router.match("GET", "/users/42")?.handlerName, "getUserById");
});

test("partner and admin pipelines enforce authentication headers", () => {
  const partner = createPartnerPipeline({ partnerPrefix: "pt_", allowedPartners: ["acme"] });
  assert.equal(partner({ headers: {} }).status, 401);
  assert.equal(partner({ headers: { "x-gateway-token": "pt_123", "x-partner-id": "acme" } }).allowed, true);

  const admin = createAdminPipeline({ adminPrefix: "adm_" });
  assert.equal(admin({ headers: { "x-gateway-token": "adm_1", "x-mfa-verified": "true" } }).allowed, true);
});

test("limiter, rbac, policy window, and redactor pass baseline checks", async () => {
  const limiter = new ConcurrencyLimiter(2);
  const res = await limiter.execute("orders", async () => "ok");
  assert.equal(res, "ok");
  assert.equal(limiter.activeCount("orders"), 0);

  const perms = resolveRolePermissions({
    viewer: { allow: ["orders:read"] },
    editor: { inherits: ["viewer"], allow: ["orders:write"] },
  }, "editor");
  assert.deepEqual(perms, ["orders:read", "orders:write"]);

  assert.equal(verifyTimestampWindow(100, 200, 220, 30).valid, true);
  assert.equal(redactAuditPayload({ apiKey: "short" }).apiKey, "[REDACTED]");
});
