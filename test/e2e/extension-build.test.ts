// The built browser extension in dist/extension (needs `npm run build`, which test:e2e runs first).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { VERSION } from "../../src/version.js";
import { EXTENSION_PUBLIC_KEY } from "../../src/web/extension/key.js";
import { BUILD_FILE, DAEMON_FILE } from "../../src/web/extension/protocol.js";
import { DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT } from "../../src/web/extension/dialog-token.js";

const dir = new URL("../../dist/extension/", import.meta.url);
const read = (f: string): string => readFileSync(new URL(f, dir), "utf8");

describe("built extension", () => {
  it("has exactly its files, a filled-in manifest and a build id of VERSION plus a content hash", () => {
    expect(readdirSync(dir).sort()).toEqual(["background.js", BUILD_FILE, "dialogs.js", "hook-bridge.js", "hook.js", "icon-128.png", "icon-16.png", "icon-32.png", "icon-48.png", "manifest.json", "offscreen.html", "offscreen.js", "popup.html", "popup.js", "work.html", "work.js"].sort());
    const manifest = JSON.parse(read("manifest.json")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ manifest_version: 3, name: BRAND.product, key: EXTENSION_PUBLIC_KEY });
    expect((JSON.parse(read(BUILD_FILE)) as { build: string }).build).toMatch(new RegExp(`^${VERSION.replace(/[.+]/g, "\\$&")}\\+[0-9a-f]{12}$`));
  });

  it("background.js carries its own build id (the one in build.json), so code left running under newer files is told to reload", () => {
    const build = (JSON.parse(read(BUILD_FILE)) as { build: string }).build;
    const bg = read("background.js");
    expect(bg).toContain(JSON.stringify(build));
    expect(bg).not.toContain("@@SONBAL_EXTENSION_BUILD@@");
  });

  it("the bundles are browser code: no Node modules, and the popup page loads its script", () => {
    for (const f of ["background.js", "dialogs.js", "hook.js", "hook-bridge.js", "popup.js", "work.js"]) expect(read(f)).not.toMatch(/\bnode:|require\(/);
    // The content script runs in the page's own world: one function expression, so it leaves no global of its own.
    expect(read("dialogs.js").trim()).toMatch(/^"use strict";\s*\(\(\) => \{[\s\S]*\}\)\(\);$/);
    // It names no product, and it and background.js keep the slot the daemon fills with each install's token.
    expect(read("dialogs.js").toLowerCase()).not.toContain(BRAND.cli.toLowerCase());
    for (const f of ["dialogs.js", "background.js"]) expect(read(f)).toContain(DIALOG_TOKEN_SLOT);
    // The page's key is a slot of its own, not a slice of the token slot that a bundler could fold before installing.
    for (const f of ["dialogs.js", "background.js"]) {
      expect(read(f)).toContain(DIALOG_KEY_SLOT);
      expect(read(f)).not.toMatch(/@@DIALOG_TOKEN@@["'`]\s*\.\s*(slice|substr|substring)/);
    }
    expect(read("dialogs.js")).not.toMatch(/slice\(\s*-12\s*\)/);   // no slice of the token left in the page-world script: the key is filled in whole
    // The page hook's two scripts are IIFEs too, and name no product (they run in work sites' pages).
    for (const f of ["hook.js", "hook-bridge.js"]) {
      expect(read(f).trim()).toMatch(/^"use strict";\s*\(\(\) => \{[\s\S]*\}\)\(\);$/);
      expect(read(f).toLowerCase()).not.toContain(BRAND.cli.toLowerCase());
    }
    expect(read("popup.html")).toContain('<script type="module" src="popup.js">');
    expect(read("work.html")).toContain(`<title>${BRAND.product} work window</title>`);
    expect(read("work.html")).not.toMatch(/__PRODUCT__/);
    // Its only script sets the title to the pass's nonce title (W6 Task 20).
    expect(read("work.html")).toContain('<script type="module" src="work.js">');
    expect(existsSync(new URL(DAEMON_FILE, dir))).toBe(false);   // written by the daemon into the installed copy only
  });
});
