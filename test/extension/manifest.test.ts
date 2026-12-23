import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildManifest, chromeVersion, PRODUCT_PLACEHOLDER } from "../../extension/manifest.js";
import { BRAND } from "../../src/brand.js";
import { VERSION } from "../../src/version.js";
import { EXTENSION_PUBLIC_KEY, extensionIdOf } from "../../src/web/extension/key.js";
import { EXTENSION_IDS } from "../../src/web/extension/protocol.js";

const template = JSON.parse(readFileSync("extension/manifest.template.json", "utf8")) as Record<string, unknown>;
const manifest = buildManifest(template, { product: BRAND.product, version: VERSION, key: EXTENSION_PUBLIC_KEY });

describe("extension manifest", () => {
  it("has the exact permissions, the module service worker and the popup", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["background", "tabs", "scripting", "downloads", "storage", "alarms", "webNavigation", "declarativeNetRequest", "webRequest", "webRequestAuthProvider", "debugger", "contentSettings", "offscreen", "clipboardWrite"]);
    // Child-session sendCommand({tabId, sessionId}) needs Chrome 125.
    expect(manifest.minimum_chrome_version).toBe("125");
    expect(Object.keys(manifest.icons as object)).toEqual(["16", "32", "48", "128"]);
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
    expect((manifest.action as Record<string, unknown>).default_popup).toBe("popup.html");
    // One content script: the dialogs answerer, in the page's own world before its scripts (it acts in marked frames only).
    expect(manifest.content_scripts).toEqual([{ matches: ["<all_urls>"], js: ["dialogs.js"], run_at: "document_start", all_frames: true, world: "MAIN" }]);
    // No file of the extension is a web page's to read: the port file with the handshake secret stays private.
    expect(manifest).not.toHaveProperty("web_accessible_resources");
  });

  it("carries the key and takes its name and description from BRAND", () => {
    expect(manifest.key).toBe(EXTENSION_PUBLIC_KEY);
    expect(manifest.name).toBe(BRAND.product);
    expect(manifest.description).toContain(BRAND.product);
    // m7: it says what the extension does now: reads pages and controls tabs (it holds `debugger`), at most 132 characters.
    expect(manifest.description).toMatch(/read pages and control tabs/);
    expect((manifest.description as string).length).toBeLessThanOrEqual(132);
    expect(JSON.stringify(manifest)).not.toContain(PRODUCT_PLACEHOLDER);
  });

  it("the key's extension id is the one the daemon allows", () => {
    expect(extensionIdOf(manifest.key as string)).toBe(EXTENSION_IDS[0]);
  });

  it("version is VERSION in the form Chrome accepts", () => {
    expect(manifest.version).toBe(chromeVersion(VERSION));
    expect(manifest.version).toMatch(/^\d+(\.\d+){0,3}$/);
  });

  it("maps other version forms to their numeric core and keeps the full one as version_name", () => {
    expect(chromeVersion("0.1.0")).toBe("0.1.0");
    expect(chromeVersion("1.2.3-beta.1")).toBe("1.2.3");
    expect(chromeVersion("1.2.3+build.5")).toBe("1.2.3");
    expect(chromeVersion("1.2.3.4.5")).toBe("1.2.3.4");
    expect(chromeVersion("01.002.3")).toBe("1.2.3");
    expect(chromeVersion("1.70000.0")).toBe("1");
    expect(chromeVersion("dev")).toBe("0");
    const pre = buildManifest(template, { product: "X", version: "2.0.0-rc.1", key: "k" });
    expect(pre.version).toBe("2.0.0");
    expect(pre.version_name).toBe("2.0.0-rc.1");
    expect(buildManifest(template, { product: "X", version: "2.0.0", key: "k" })).not.toHaveProperty("version_name");
  });
});
