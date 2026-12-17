import { describe, expect, it } from "vitest";
import { adminPageRefusal, requestBlockedOrigins } from "../../src/core/admin-origin.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";

const ADMIN = "http://127.0.0.1:7662";
const coreWith = (block_requests: boolean) => ({
  selfOrigins: new Set([ADMIN]),
  config: { get: () => ({ ...DEFAULT_CONFIG, admin: { ...DEFAULT_CONFIG.admin, block_requests } }) },
});

describe("admin.block_requests", () => {
  it("is off by default, so connectors and the web reader may reach the admin page", () => {
    expect(DEFAULT_CONFIG.admin.block_requests).toBe(false);
    expect(requestBlockedOrigins(coreWith(false))).toBeUndefined();
    expect(adminPageRefusal(requestBlockedOrigins(coreWith(false)), `${ADMIN}/approvals`, "connectors")).toBeUndefined();
  });

  it("when on, refuses the admin page and names the setting", () => {
    const r = adminPageRefusal(requestBlockedOrigins(coreWith(true)), `${ADMIN}/approvals`, "the web reader");
    expect(r?.origin).toBe(ADMIN);
    expect(r?.next_steps[0]).toContain("admin.block_requests");
    expect(adminPageRefusal(requestBlockedOrigins(coreWith(true)), "https://example.com/", "the web reader")).toBeUndefined();
  });

  it("browser control's refusal names browser.block_admin", () => {
    expect(adminPageRefusal(new Set([ADMIN]), `${ADMIN}/`, "browser control", "browser.block_admin")?.next_steps[0]).toContain("browser.block_admin");
  });
});
