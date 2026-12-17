import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { applyImport, planImport, readSources } from "../../src/mcp-ext/import.js";
import { testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const FIX = join(import.meta.dirname, "..", "fixtures", "mcp-import");
const VALUES = ["argkeyvalue123456789", "notes-token-value-abc", "urltokenvalue999", "header-bearer-value-55", "codexpassvalue42", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z", "docs-env-token-value"];

function fakeHome(): { home: string; appData: string } {
  const home = tmpDir("mcp-import-home-"), appData = join(home, "AppData", "Roaming");
  copyFileSync(join(FIX, "claude.json"), join(home, ".claude.json"));
  mkdirSync(join(appData, "Claude"), { recursive: true });
  copyFileSync(join(FIX, "desktop.json"), join(appData, "Claude", "claude_desktop_config.json"));
  mkdirSync(join(home, ".codex"), { recursive: true });
  copyFileSync(join(FIX, "codex.toml"), join(home, ".codex", "config.toml"));
  return { home, appData };
}
const env = { DOCS_TOKEN_FOR_TEST: "docs-env-token-value" };

const open: Core[] = [];
afterEach(async () => { for (const c of open.splice(0)) await c.close(); });

describe("mcp import", () => {
  it("reads Claude Code (global and per project), Claude Desktop and Codex", () => {
    const c = readSources({ ...fakeHome(), env });
    const names = c.map((x) => `${x.from}:${x.name}`).sort();
    expect(names).toEqual(["claude:Notes Server", "claude:Notes-Server", "claude:notes-server", "claude:old-sse", "claude:sonbal", "claude:web-api", "codex:remote_docs", "codex:tracker", "desktop:files"].sort());
  });

  it("plans ids, merges identical servers, renames conflicts, skips sonbal and SSE", () => {
    const plan = planImport(readSources({ ...fakeHome(), env }), { existing: ["files"] });
    const ids = plan.items.map((i) => i.id).sort();
    expect(ids).toEqual(["files", "notes_server", "notes_server_2", "remote_docs", "tracker", "web_api"].sort());
    expect(plan.items.find((i) => i.id === "notes_server")!.sources).toHaveLength(2);   // global and project copy merged
    expect(plan.items.find((i) => i.id === "files")!.conflict).toBe("exists");
    expect(plan.skipped.map((s) => s.name).sort()).toEqual(["old-sse", "sonbal"]);
  });

  it("moves named keys from env, headers, args, url query and Codex bearer_token_env_var into placeholders", () => {
    const plan = planImport(readSources({ ...fakeHome(), env }), { existing: [] });
    const notes = plan.items.find((i) => i.id === "notes_server")!;
    expect(notes.def.env).toEqual({ NOTES_TOKEN: "{{secret.notes_token}}", LOG_LEVEL: "debug" });
    expect(notes.def.args).toEqual(["-y", "notes-mcp", "--api-key", "{{secret.api_key}}"]);
    const web = plan.items.find((i) => i.id === "web_api")!;
    expect(web.def.url).toBe("https://mcp.example.test/mcp?token={{secret.token}}");
    expect(web.def.headers).toEqual({ Authorization: "Bearer {{secret.authorization}}" });
    const tracker = plan.items.find((i) => i.id === "tracker")!;
    expect(tracker.def.args).toEqual(["serve", "--password={{secret.password}}"]);
    const docs = plan.items.find((i) => i.id === "remote_docs")!;
    expect(docs.def.headers).toEqual({ Authorization: "Bearer {{secret.docs_token_for_test}}" });
    expect(docs.secrets.map((s) => s.field)).toEqual(["docs_token_for_test"]);
  });

  it("never prints a key value in the plan", () => {
    const plan = planImport(readSources({ ...fakeHome(), env }), { existing: [] });
    const shown = JSON.stringify(plan);
    for (const v of VALUES) expect(shown).not.toContain(v);
  });

  it("names a long unnamed value as a maybe-secret without moving it, and moves it when asked", () => {
    const plan = planImport(readSources({ ...fakeHome(), env }), { existing: [] });
    const files = plan.items.find((i) => i.id === "files")!;
    expect(files.maybe_secrets).toEqual(["env OPAQUE"]);
    expect(JSON.stringify(plan)).not.toContain("aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z");
    const forced = planImport(readSources({ ...fakeHome(), env }), { existing: [], forceSecret: ["OPAQUE"] });
    expect(forced.items.find((i) => i.id === "files")!.def.env).toEqual({ OPAQUE: "{{secret.opaque}}" });
  });

  it("apply writes definitions with placeholders and puts the keys in the vault", async () => {
    const core = await testCore(); open.push(core);
    const plan = planImport(readSources({ ...fakeHome(), env }), { existing: [], only: ["notes_server", "web_api"] });
    expect(plan.items.map((i) => i.id).sort()).toEqual(["notes_server", "web_api"]);
    const res = await applyImport(plan, core, { fetchTools: false });
    expect(res.map((r) => r.id).sort()).toEqual(["notes_server", "web_api"]);
    const text = readFileSync(join(core.paths.connectors, "notes_server.yaml"), "utf8");
    expect(text).toContain("{{secret.notes_token}}"); expect(text).not.toContain("notes-token-value-abc");
    expect(core.vault.resolveField("notes_server", undefined, "notes_token")?.value).toBe("notes-token-value-abc");
    expect(core.vault.resolveField("web_api", undefined, "authorization")?.value).toBe("header-bearer-value-55");
    expect(core.registry.get("web_api")!.def).toMatchObject({ kind: "mcp", transport: "http" });
  });
});

describe("connector_import tool", () => {
  it("is refused outside the PC (a remote or hub session): run it on the PC that has these settings", async () => {
    const { connect, text } = await import("../helpers/mcp.js");
    const { registerCoreTools } = await import("../../src/mcp/tools/index.js");
    const { VERSION } = await import("../../src/version.js");
    const c = await connect({
      route: "remote",
      register: (t, core) => registerCoreTools(t, core, { secretUrl: () => "", open: async () => true, adminUrl: () => "", approvalUrl: () => "" }, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    });
    try {
      expect(text(await c.call("connector_import", {}))).toMatch(/run it on the PC that has these settings/);
    } finally { await c.client.close(); await c.core.close(); }
  });
});

describe("final review fixes (import)", () => {
  const cand = (o: Partial<import("../../src/mcp-ext/import.js").ImportCandidate>) => ({ from: "file" as const, file: "f.json", name: "srv", transport: "stdio" as const, command: "npx", ...o });
  it("C2: header args, URLs in args, URL user:password and values starting with - never print", () => {
    const vals = ["hdr-bearer-value-61", "argurl-key-value-62", "userinfo-pass-63", "-dashvalue64", "urlq-key-65"];
    const plan = planImport([
      cand({ name: "a", args: ["mcp-remote", "https://h.test/mcp", "--header", `Authorization: Bearer ${vals[0]}`] }),
      cand({ name: "b", args: ["mcp-remote", `https://h.test/mcp?api_key=${vals[1]}`] }),
      cand({ name: "c", transport: "http", command: undefined, url: `https://user:${vals[2]}@h.test/mcp?api_key=${vals[4]}` }),
      cand({ name: "d", args: ["--api-key", vals[3]!] }),
    ], { existing: [] });
    const shown = JSON.stringify(plan);
    for (const v of vals) expect(shown).not.toContain(v);
    const c = plan.items.find((i) => i.id === "c")!;
    expect(String(c.def.url)).toMatch(/^https:\/\/user:\{\{secret\.[a-z_]+\}\}@h\.test\/mcp\?api_key=\{\{secret\.api_key\}\}$/);
    expect(plan.items.find((i) => i.id === "a")!.def.args).toEqual(["mcp-remote", "https://h.test/mcp", "--header", "Authorization: Bearer {{secret.authorization}}"]);
  });
});
