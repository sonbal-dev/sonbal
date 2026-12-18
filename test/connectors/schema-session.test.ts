// The `session` block of a connector and its `via: session` tools (design 2026-12-18-browser-session-requests): what a
// definition may declare, and the first version's rule that such a tool must be a read.
import { describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";

const base = "sonbal: 1\nid: x\nkind: http\ntitle: X\nhosts:\n  default: https://api.x.example\n";
const session = 'session:\n  site: https://x.example\n  headers: { authorization: "bearer {{cookie:token_}}", app: "1" }\n';
const errors = (text: string): string => parseConnector(text, "x").errors.map((e) => e.message).join(" | ");

describe("connector session", () => {
  it("accepts a session with header templates and a via: session read tool (a GET, or a POST an effects rule calls a read)", () => {
    const text = base + session
      + "effects:\n  - { match: { method: POST, path: /list/* }, effect: read }\n"
      + "tools:\n"
      + "  - { name: a, description: A, via: session, request: { path: /a } }\n"
      + "  - { name: b, description: B, via: session, request: { method: POST, path: /list/main, json: { p: 1 } } }\n";
    const r = parseConnector(text, "x");
    expect(r.errors).toEqual([]);
    expect(r.def!.session).toEqual({ site: "https://x.example", headers: { authorization: "bearer {{cookie:token_}}", app: "1" } });
    expect(r.def!.tools!.map((t) => t.via)).toEqual(["session", "session"]);
  });

  it("accepts local and session storage templates with a dot path, login_check and logged_in", () => {
    const text = base + "session:\n  site: https://x.example\n  login_check: /me\n  logged_in: { cookie: sid }\n"
      + '  headers: { x-a: "{{local:auth.token}}", x-b: "{{session:k}}" }\n';
    expect(parseConnector(text, "x").errors).toEqual([]);
    expect(parseConnector(base + "session:\n  site: https://x.example\n  logged_in: { text: Log out }\n", "x").errors).toEqual([]);
  });

  it("rejects a via: session tool that is not a read: a declared write, or a POST nothing classifies as a read", () => {
    expect(errors(base + session + "tools:\n  - { name: w, description: W, via: session, effect: write, request: { path: /a } }\n"))
      .toMatch(/via: session.*read/);
    expect(errors(base + session + "tools:\n  - { name: w, description: W, via: session, request: { method: POST, path: /a } }\n"))
      .toMatch(/classified as write.*via: session.*read/);
  });

  it("rejects a via: session tool without a session block, and a session on an mcp or bundle connector", () => {
    expect(errors(base + "tools:\n  - { name: a, description: A, via: session, request: { path: /a } }\n")).toMatch(/needs a session/);
    expect(errors("sonbal: 1\nid: x\nkind: bundle\nmembers: [a]\n" + session)).toMatch(/session/);
  });

  it("rejects unknown template kinds, a site with a path, logged_in with two checks or none, and a login_check without a slash", () => {
    expect(errors(base + 'session:\n  site: https://x.example\n  headers: { a: "{{secret.k}}" }\n')).toMatch(/cookie:|local:|session:/);
    expect(errors(base + 'session:\n  site: https://x.example\n  headers: { a: "{{env:HOME}}" }\n')).toMatch(/cookie:|local:|session:/);
    expect(errors(base + 'session:\n  site: https://x.example\n  headers: { a: "{{cookie:}}" }\n')).toMatch(/cookie:/);
    expect(errors(base + "session:\n  site: https://x.example/login\n")).toMatch(/site/);
    expect(errors(base + "session:\n  site: https://x.example\n  logged_in: { text: a, cookie: b }\n")).toMatch(/logged_in/);
    expect(errors(base + "session:\n  site: https://x.example\n  logged_in: {}\n")).toMatch(/logged_in/);
    expect(errors(base + "session:\n  site: https://x.example\n  login_check: me\n")).toMatch(/login_check/);
  });
});
