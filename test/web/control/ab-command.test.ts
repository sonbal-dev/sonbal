import { describe, expect, it } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { AB_GLOBAL_FLAGS, CMDS_MAX, intercept, OUTSIDE_SESSION_VERBS, parseCommand, refusedVerb } from "../../../src/web/control/engines/ab-command.js";

const LF = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const argv = (line: string): string[] => parseCommand(line).argv;
const refusal = (line: string): SonbalError => {
  try {
    parseCommand(line);
  } catch (e) {
    if (e instanceof SonbalError) return e;
    throw e;
  }
  throw new Error(`not refused: ${line}`);
};

describe("parseCommand", () => {
  it("splits words on whitespace, a line feed included", () => {
    expect(argv("click   @e1")).toEqual(["click", "@e1"]);
    expect(argv("click\n@e1")).toEqual(["click", "@e1"]);
    expect(parseCommand("click @e1")).toEqual({ line: "click @e1", argv: ["click", "@e1"], verb: "click" });
  });

  it("keeps escapes, quotes, line feeds and Unicode inside double quotes", () => {
    expect(argv(`fill @e5 "say ${BS}"hi${BS}" 안녕${LF}둘째 줄"`)).toEqual(["fill", "@e5", `say "hi" 안녕${LF}둘째 줄`]);
    expect(argv(`upload @e3 "C:${BS}new${BS}temp.txt"`)).toEqual(["upload", "@e3", `C:${BS}new${BS}temp.txt`]);
    expect(argv(`type @e2 "a${BS}tb"`)).toEqual(["type", "@e2", `a${BS}tb`]);
    expect(argv(`type @e2 "back${BS}${BS}slash"`)).toEqual(["type", "@e2", `back${BS}slash`]);
    expect(argv(`type @e2 "😀 ${BS}$x"`)).toEqual(["type", "@e2", `😀 ${BS}$x`]);
  });

  it("takes single quotes literally and joins adjacent segments", () => {
    expect(argv(`type @e2 'it'${BS}''s'`)).toEqual(["type", "@e2", "it's"]);
    expect(argv(`type @e2 'a${BS}tb "x"'`)).toEqual(["type", "@e2", `a${BS}tb "x"`]);
    expect(argv('type @e2 a"b c"d')).toEqual(["type", "@e2", "ab cd"]);
    expect(argv('fill @e1 ""')).toEqual(["fill", "@e1", ""]);
  });

  it("reads a backslash outside quotes as the next character", () => {
    expect(argv(`type @e2 a${BS} b`)).toEqual(["type", "@e2", "a b"]);
  });

  it("refuses an unclosed quote with its column", () => {
    const e = refusal('click "@e3');
    expect(e.cause).toBe("bad_request");
    expect(e.message).toBe("unclosed quote at column 7; nothing was sent");
    expect(refusal("click '@e3").message).toContain("column 7");
  });

  it("refuses an empty command", () => {
    expect(refusal("   ").cause).toBe("bad_request");
  });

  it("refuses a global flag anywhere, quoted or with a value", () => {
    for (const l of ["--cdp x", "get title --pin-tab", "click @e1 --headed=true", "-p x snapshot", "snapshot -V", "--profile=x open a"]) {
      const e = refusal(l);
      expect(e.cause).toBe("bad_request");
      expect(e.message).toContain("is set by Sonbal");
    }
    expect(refusal('fill @e1 "--headed"').message).toContain("browser_run");
  });

  it("lets snapshot options and ordinary text through", () => {
    expect(argv("snapshot -i -c -d 3 -s main")).toEqual(["snapshot", "-i", "-c", "-d", "3", "-s", "main"]);
    expect(argv("fill @e1 -5")).toEqual(["fill", "@e1", "-5"]);
  });
});

describe("AB_GLOBAL_FLAGS", () => {
  it("holds the 55 + 10 listed flags of agent-browser 0.45.1 and the short forms", () => {
    expect(CMDS_MAX).toBe(50);
    expect(new Set(AB_GLOBAL_FLAGS).size).toBe(AB_GLOBAL_FLAGS.length);
    for (const f of ["--cdp", "--pin-tab", "--profile", "--headers", "--version", "-p", "-v", "-q", "-V"]) expect(AB_GLOBAL_FLAGS).toContain(f);
    // New in 0.45.1: a WebDriver endpoint, the daemon limit, the reply shape and the browser's scrolling are Sonbal's.
    for (const f of ["--capabilities", "--max-sessions", "--observe", "--smooth-scrolling"]) expect(AB_GLOBAL_FLAGS).toContain(f);
    expect(AB_GLOBAL_FLAGS.filter((f) => f.startsWith("--")).length).toBe(65);
    for (const f of ["-i", "-c", "-d", "-s"]) expect(AB_GLOBAL_FLAGS).not.toContain(f);
  });
});

describe("intercept", () => {
  const kind = (l: string) => intercept(parseCommand(l));

  it("sends ordinary commands to the engine", () => {
    expect(kind("click @e1")).toEqual({ kind: "engine" });
    expect(kind("tab keep live")).toEqual({ kind: "engine" });
  });

  it("takes the page waits it can poll itself, and leaves the rest to the engine (FC-08)", () => {
    expect(kind('wait --text "Done here"')).toEqual({ kind: "wait", wait: { mode: "text", value: "Done here" } });
    expect(kind('wait --text Done --timeout 60000')).toEqual({ kind: "wait", wait: { mode: "text", value: "Done", timeoutMs: 60000 } });
    expect(kind('wait --fn "window.ready === true"')).toEqual({ kind: "wait", wait: { mode: "fn", value: "window.ready === true" } });
    expect(kind('wait --url "**/dash"')).toEqual({ kind: "wait", wait: { mode: "url", value: "**/dash" } });
    expect(kind('wait "#spinner"')).toEqual({ kind: "wait", wait: { mode: "selector", value: "#spinner", state: "visible" } });
    expect(kind('wait "#spinner" --state hidden --timeout 5000')).toEqual({ kind: "wait", wait: { mode: "selector", value: "#spinner", state: "hidden", timeoutMs: 5000 } });
    for (const l of ["wait 2000", "wait @e5", "wait @e5 --state detached", "wait --load networkidle", "wait --download", "wait 'xpath=//a'",
      "wait //div", "wait --text", "wait --text a --fn b", "wait --text a --state hidden", "wait --text a --timeout x", "wait --text a --other"]) {
      expect(kind(l), l).toEqual({ kind: "engine" });
    }
    // --state with anything else is still the global auth-state flag Sonbal owns.
    expect(() => kind("wait #a --state odd")).toThrow("--state is set by Sonbal");
    expect(() => kind("--state x.json wait #a")).toThrow("--state is set by Sonbal");
  });

  it("takes screenshots, downloads and dialogs", () => {
    expect(kind("screenshot")).toEqual({ kind: "shot", o: {} });
    expect(kind("screenshot --full")).toEqual({ kind: "shot", o: { fullPage: true } });
    expect(kind("download @e4")).toEqual({ kind: "download", ref: "@e4" });
    expect(kind("download @e4 out.pdf")).toEqual({ kind: "download", ref: "@e4", save: "out.pdf" });
    expect(kind("dialog accept")).toEqual({ kind: "dialog", accept: true });
    expect(kind('dialog accept "my text"')).toEqual({ kind: "dialog", accept: true, text: "my text" });
    expect(kind("dialog dismiss")).toEqual({ kind: "dialog", accept: false });
    expect(kind("dialog status")).toEqual({ kind: "engine" });
  });

  it("takes open, goto and navigate", () => {
    for (const v of ["open", "goto", "navigate"]) expect(kind(`${v} https://example.com/a`)).toEqual({ kind: "open", url: "https://example.com/a" });
  });

  it("takes eval as one expression", () => {
    expect(kind('eval "document.title"')).toEqual({ kind: "eval", expression: "document.title" });
    expect(kind("eval 1 + 2")).toEqual({ kind: "eval", expression: "1 + 2" });
  });

  it("an eval not wholly in one pair of quotes keeps the expression as written: its own quotes stay", () => {
    expect(kind("eval (()=>document.querySelectorAll('#product-list > li').length)()")).toEqual({ kind: "eval", expression: "(()=>document.querySelectorAll('#product-list > li').length)()" });
    expect(kind(`eval document.querySelector("a.b").id`)).toEqual({ kind: "eval", expression: `document.querySelector("a.b").id` });
    expect(kind(`eval "a"+"b"`)).toEqual({ kind: "eval", expression: `"a"+"b"` });
    expect(kind(`eval   'x'.length  `)).toEqual({ kind: "eval", expression: `'x'.length` });
    // Wholly quoted: the quotes are the command line's, and come off as before.
    expect(kind(`eval "document.querySelector('#a').id"`)).toEqual({ kind: "eval", expression: "document.querySelector('#a').id" });
    expect(kind(`eval 'document.title'`)).toEqual({ kind: "eval", expression: "document.title" });
    expect(kind(String.raw`eval "say \"hi\""`)).toEqual({ kind: "eval", expression: `say "hi"` });
  });

  it("takes tab actions", () => {
    expect(kind("tab")).toEqual({ kind: "tab", action: "list" });
    expect(kind("tab list")).toEqual({ kind: "tab", action: "list" });
    expect(kind("tab new https://example.com")).toEqual({ kind: "tab", action: "new", arg: "https://example.com" });
    expect(kind("tab new")).toEqual({ kind: "tab", action: "new" });
    expect(kind("tab close 2")).toEqual({ kind: "tab", action: "close", arg: "2" });
    expect(kind("tab 2")).toEqual({ kind: "tab", action: "switch", arg: "2" });
  });

  it("refuses what Sonbal owns", () => {
    for (const l of ["close", "close --all", "connect 9222", "install", "session list"]) {
      const r = kind(l);
      expect(r.kind).toBe("refused");
    }
    expect((kind("close") as { why: string }).why).toContain("browser_tabs");
    expect((kind("batch \"click @e1\"") as { why: string }).why).toContain("cmds");
  });

  it("refuses state and auth (they write the browser's cookies or a password to files of the engine's own); pdf goes to the engine", () => {
    for (const l of ["state save ./auth.json", "state load ./auth.json", "state list", "auth save me --url https://x.example --username a", "auth login me", "auth list"]) {
      expect(kind(l).kind, l).toBe("refused");
    }
    expect((kind("state save ./a.json") as { why: string }).why).toContain("cookies");
    expect((kind("auth login me") as { why: string }).why).toContain("password");
    expect(kind("pdf page.pdf")).toEqual({ kind: "engine" });
  });

  it("refuses the commands that act outside the session (the machine, the install, outside services), each with its reason and a next step", () => {
    const lines: Record<string, RegExp> = {
      "upgrade": /pinned/,
      "chat open the menu": /outside AI service/,
      "mcp": /MCP server/,
      "dashboard start": /server/,
      "stream enable": /server/,
      "plugin list": /plugins/,
      "doctor --fix": /install/,
      "device list": /simulators/,
      "skills list": /skills/,
      "profiles": /profiles/,
      "inspect": /browser_tabs show/,
    };
    for (const [l, why] of Object.entries(lines)) {
      const r = kind(l);
      expect(r.kind, l).toBe("refused");
      expect((r as { why: string }).why, l).toMatch(why);
      expect((r as { why: string }).why, l).toContain("nothing was sent");
    }
    expect(OUTSIDE_SESSION_VERBS).toEqual(expect.arrayContaining(Object.keys(lines).map((l) => l.split(" ")[0]!)));
    // Every refused verb is known to the refusal check help uses; ordinary ones are not.
    for (const v of ["close", "connect", "install", "session", "batch", "state", "auth", ...OUTSIDE_SESSION_VERBS]) expect(refusedVerb(v), v).toBe(true);
    for (const v of ["click", "snapshot", "pdf", "screenshot", "tab", "record", "profiler"]) expect(refusedVerb(v), v).toBe(false);
  });

  it("maps a placeholder in the text of fill, type, keyboard and press to a secret entry", () => {
    expect(kind('fill @e5 "{{secret:demo.password}}"')).toEqual({ kind: "secret", verb: "fill", target: "@e5", text: "{{secret:demo.password}}", clear: true, mode: "insert" });
    expect(kind('fill @e5 -- "{{secret:demo.password}}"')).toMatchObject({ kind: "secret", target: "@e5", clear: true, mode: "insert" });
    expect(kind('type @e2 --clear -- "{{secret:demo.username}}"')).toMatchObject({ kind: "secret", verb: "type", target: "@e2", clear: true, mode: "keys" });
    expect(kind('type @e2 "{{secret:demo.username}}"')).toMatchObject({ kind: "secret", target: "@e2", clear: false, mode: "keys" });
    const delayed = kind('type @e2 --delay 50 "{{secret:demo.username}}"') as { hints?: string[] };
    expect(delayed).toMatchObject({ kind: "secret", target: "@e2", mode: "keys" });
    expect(delayed.hints?.join(" ")).toContain("--delay");
    const k = kind('keyboard type "{{secret:demo.totp}}"');
    expect(k).toMatchObject({ kind: "secret", verb: "keyboard", text: "{{secret:demo.totp}}", clear: false, mode: "keys" });
    expect(k).not.toHaveProperty("target");
    expect(kind('keyboard inserttext "{{secret:demo.totp}}"')).toMatchObject({ kind: "secret", mode: "insert" });
    expect(kind('press "{{secret:demo.pin}}"')).toMatchObject({ kind: "secret", verb: "press", mode: "keys" });
  });

  it("refuses a placeholder anywhere else", () => {
    for (const l of [
      'click "{{secret:a.b}}"', 'open "https://x.test/?k={{secret:a.b}}"', 'eval "{{secret:a.b}}"', 'upload @e1 "{{secret:a.b}}"',
      'fill "{{secret:a.b}}" text', 'keyboard press "{{secret:a.b}}"', 'type "{{secret:a.b}}" "x"',
    ]) {
      const r = kind(l);
      expect(r.kind, l).toBe("refused");
      expect((r as { why: string }).why, l).toBe("a secret placeholder goes only in the text of fill, type, keyboard type/inserttext or press; nothing was sent");
    }
  });

  it("leaves lines without a placeholder to the engine", () => {
    expect(kind('fill @e5 "plain"')).toEqual({ kind: "engine" });
    expect(kind("press Enter")).toEqual({ kind: "engine" });
  });
});
