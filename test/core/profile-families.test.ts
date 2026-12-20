// Profile families (a profile named <base>_<x> or <base>-<x> uses the host of the declared profile <base>) and
// per-host rate limits (limits.hosts). Fake hosts and keys only.
import { describe, expect, it } from "vitest";
import { limiterProfile, profileBase, profileHost } from "../../src/connectors/profiles.js";
import { parseConnector, type ConnectorDef } from "../../src/connectors/schema.js";
import { resolveHost } from "../../src/core/effects.js";
import { limitSpec } from "../../src/core/limiter.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, SEND, TEST_SESSION, testCore } from "../helpers/test-core.js";
import { describeTool } from "../../src/mcp/tools/describe.js";

const def = (profiles: ConnectorDef["profiles"], hosts: Record<string, string> = { real: "https://real.example.test", paper: "https://paper.example.test", sim: "https://sim.example.test" }) =>
  ({ id: "x", hosts, profiles }) as unknown as ConnectorDef;

describe("profileBase and profileHost", () => {
  const d = def({ paper: { host: "paper" }, paper_sim: { host: "sim" }, team: {} });

  it("an exact declaration wins, with or without a host", () => {
    expect(profileBase(d, "paper")).toBe("paper");
    expect(profileBase(d, "paper_sim")).toBe("paper_sim");
    expect(profileHost(d, "paper_sim")).toBe("sim");
    expect(profileBase(d, "team")).toBe("team");
    expect(profileHost(d, "team")).toBeUndefined();
  });

  it("<base>_<x> and <base>-<x> inherit the declared base's host", () => {
    expect([profileBase(d, "paper_fo"), profileHost(d, "paper_fo")]).toEqual(["paper", "paper"]);
    expect([profileBase(d, "paper-fo"), profileHost(d, "paper-fo")]).toEqual(["paper", "paper"]);
    expect(profileHost(d, "paper_fo_2")).toBe("paper");
  });

  it("the longest declared base wins", () => {
    expect([profileBase(d, "paper_sim_2"), profileHost(d, "paper_sim_2")]).toEqual(["paper_sim", "sim"]);
    expect(profileHost(d, "paper_sim-x")).toBe("sim");
    expect(profileHost(d, "paper_simx")).toBe("paper");   // "paper_simx" is paper + "_simx", not paper_sim + "x"
  });

  it("only _ and - separate a family member; an empty suffix or another separator is not one", () => {
    for (const name of ["paperx", "paper2", "paper.fo", "paper_", "paper-", "Paper_fo", "xpaper_fo"]) {
      expect(profileBase(d, name), name).toBe(name);
      expect(profileHost(d, name), name).toBeUndefined();
    }
  });

  it("a declared profile without a host is never a base; no profiles at all means no family", () => {
    expect(profileBase(d, "team_a")).toBe("team_a");
    expect(profileHost(d, "team_a")).toBeUndefined();
    expect(profileBase(def(undefined), "paper_fo")).toBe("paper_fo");
    expect(profileHost(def(undefined), "paper_fo")).toBeUndefined();
  });

  it("inherited object keys are not profiles", () => {
    expect(profileHost(d, "constructor")).toBeUndefined();
    expect(profileHost(d, "toString_x")).toBeUndefined();
  });

  it("resolveHost follows the family", () => {
    const r = def({ paper: { host: "paper" } }, { default: "https://real.example.test", paper: "https://paper.example.test" });
    expect(resolveHost(r, "/a", "paper_fo")).toEqual({ hostKey: "paper", origin: "https://paper.example.test" });
    expect(resolveHost(r, "/a", "paper-2").hostKey).toBe("paper");
    expect(resolveHost(r, "/a", "paperx").hostKey).toBe("default");
    expect(resolveHost(r, "/a").hostKey).toBe("default");
  });
});

const KEY = "fakeFamilyKey123456";
const CONN = (extra = "") => `sonbal: 1
id: fam
kind: http
hosts:
  default: https://real.example.test
  paper: https://paper.example.test
profiles:
  paper: { host: paper }
credentials:
  api_key: { label: Key, required: true, profiles: true }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.api_key}}" }
effects:
  - { match: { host: paper, method: "POST|PUT|PATCH|DELETE" }, effect: write }
money: true
${extra}`;

describe("profile families in the pipeline", () => {
  it("a family member never borrows the default keys and goes to its base's host", async () => {
    const core = await testCore({ user: { "fam.yaml": CONN() }, secrets: { "fam.default.api_key": KEY, "fam.paper_fo.other": "x" } });
    expect(core.registry.borrowsDefault("fam", "paper_fo", "api_key")).toBe(false);
    expect(core.vault.resolveField("fam", "paper_fo", "api_key")).toBeUndefined();
    expect(await core.pipeline.call({ connector: "fam", method: "GET", path: "/q", account: "paper_fo" }, GET))
      .toMatchObject({ ok: false, cause: "not_configured" });
    expect(core.requests).toHaveLength(0);
    // paperx is not of the family: it is a profile of the default host and borrows the default key
    expect(core.registry.borrowsDefault("fam", "paperx", "api_key")).toBe(true);
  });

  it("with its own key, a family member's POST goes to the paper host as a write (no approval)", async () => {
    const core = await testCore({ user: { "fam.yaml": CONN() }, secrets: { "fam.default.api_key": KEY, "fam.paper_fo.api_key": "fakePaperFoKey123456" } });
    const env = await core.pipeline.call({ connector: "fam", method: "POST", path: "/order", account: "paper_fo" }, SEND);
    expect(env).toMatchObject({ ok: true, effect: "write" });
    expect(core.requests.at(-1)!.url.host).toBe("paper.example.test");
    expect(core.requests.at(-1)!.headers.authorization).toBe("Bearer fakePaperFoKey123456");
    expect(core.approvals.recent(10)).toEqual([]);
    // the default profile's POST is a trade (money host)
    expect(await core.pipeline.call({ connector: "fam", method: "POST", path: "/order" }, SEND)).toMatchObject({ cause: "needs_approval", effect: "trade" });
  });

  it("ctx.profileBase names the declared profile a family member inherits from", async () => {
    const core = await testCore({ user: { "fam.yaml": CONN() } });
    const ctx = (p?: string) => core.pipeline.context("fam", p, { tool: "t", session: TEST_SESSION, mode: "get" });
    expect([ctx("paper_fo").profile, ctx("paper_fo").profileBase]).toEqual(["paper_fo", "paper"]);
    expect(ctx("paper").profileBase).toBe("paper");
    expect(ctx("paperx").profileBase).toBe("paperx");
    expect([ctx().profile, ctx().profileBase]).toEqual(["default", "default"]);
  });
});

describe("limits.hosts", () => {
  it("parses and validates: host keys must exist and windows must parse", () => {
    const ok = parseConnector(CONN(`limits: { enforce: "15/s", hosts: { paper: "1/0.5s" } }\n`), "fam");
    expect(ok.errors).toEqual([]);
    expect(ok.def!.limits!.hosts).toEqual({ paper: "1/0.5s" });
    const unknown = parseConnector(CONN(`limits: { hosts: { papr: "1/s" } }\n`), "fam");
    expect(unknown.errors.map((e) => e.message).join("\n")).toMatch(/unknown host "papr"/);
    const bad = parseConnector(CONN(`limits: { hosts: { paper: "fast" } }\n`), "fam");
    expect(bad.errors.map((e) => e.message).join("\n")).toMatch(/Invalid rate limit "fast"/);
    const unused = parseConnector(CONN(`limits: { hosts: { default: "1/s" } }\n`), "fam");
    expect(unused.errors.map((e) => e.message).join("\n")).toMatch(/limits\.hosts\.default would never apply: .*no profile declares it/);
    const badEnforce = parseConnector(CONN(`limits: { enforce: "1/x" }\n`), "fam");
    expect(badEnforce.errors.map((e) => e.message).join("\n")).toMatch(/Invalid rate limit "1\/x"/);
  });

  it("selects the config override, else the host's limit, else enforce", () => {
    const limits = { enforce: "15/s", hosts: { paper: "1/0.5s" } };
    expect(limitSpec({}, "kis", limits, "paper")).toBe("1/0.5s");
    expect(limitSpec({}, "kis", limits, "real")).toBe("15/s");
    expect(limitSpec({}, "kis", limits, undefined)).toBe("15/s");
    expect(limitSpec({ kis: "5/s" }, "kis", limits, "paper")).toBe("5/s");
    expect(limitSpec({}, "kis", { hosts: { paper: "1/s" } }, "real")).toBe("");
    expect(limitSpec({}, "kis", undefined, "paper")).toBe("");
    expect(limitSpec({ toString: "1/s" } as Record<string, string>, "toString", limits, "paper")).toBe("1/s");
  });

  it("a profile of the paper family is paced by the paper host's limit; the default profile by enforce", async () => {
    const clock = fakeClock();
    const core = await testCore({
      clock, user: { "fam.yaml": CONN(`limits: { enforce: "100/s", hosts: { paper: "1/0.5s" } }\n`) },
      secrets: { "fam.default.api_key": KEY, "fam.paper_fo.api_key": "fakePaperFoKey123456" },
    });
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "fam", method: "GET", path: `/q${i}`, account: "paper_fo" }, GET);
    expect(clock.slept).toEqual([500, 500]);
    clock.slept.length = 0;
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "fam", method: "GET", path: `/r${i}` }, GET);
    expect(clock.slept).toEqual([10, 10]);   // enforce 100/s, evenly paced: not the paper host's 1/0.5s
    const described = await describeTool(core).handler({ connector: "fam" }, { session: { info: TEST_SESSION } } as never);
    type Described = { data: { profiles: unknown[]; limits: { enforce: string; hosts: Record<string, string>; usage: Record<string, Array<{ limit?: string }>> } } };
    const data = (described as unknown as Described).data;
    expect(data.profiles).toEqual([{ name: "paper", host: "paper" }, { name: "paper_fo", host: "paper", inherits: "paper" }]);
    expect(data.limits.hosts).toEqual({ paper: "1/0.5s" });
    expect(data.limits.usage.paper_fo![0]!.limit).toBe("1/0.5s");
    expect(data.limits.usage.default![0]!.limit).toBe("100/1s");
  });

  it("the config override limits.<id> wins over limits.hosts", async () => {
    const clock = fakeClock();
    const core = await testCore({
      clock, config: "limits:\n  fam: \"100/s\"\n", user: { "fam.yaml": CONN(`limits: { enforce: "100/s", hosts: { paper: "1/0.5s" } }\n`) },
      secrets: { "fam.paper_fo.api_key": "fakePaperFoKey123456" },
    });
    for (let i = 0; i < 3; i++) await core.pipeline.call({ connector: "fam", method: "GET", path: `/q${i}`, account: "paper_fo" }, GET);
    expect(clock.slept).toEqual([10, 10]);   // the override's 100/s, evenly paced: not 1/0.5s
  });
});

describe("limiters per key", () => {
  it("limiterProfile is the owner of the first secret credential the vault resolves, else the profile", () => {
    const d = { id: "fam", credentials: { account_no: { label: "A", secret: false }, api_key: { label: "K" } } } as unknown as ConnectorDef;
    expect(limiterProfile(d, "team", (f) => (f === "api_key" ? "fam.default.api_key" : undefined))).toBe("default");
    expect(limiterProfile(d, "team", (f) => (f === "api_key" ? "fam.team.api_key" : undefined))).toBe("team");
    expect(limiterProfile(d, "team", () => undefined)).toBe("team");
    expect(limiterProfile(d, "team", () => "other.default.api_key")).toBe("team");
    expect(limiterProfile({ id: "fam" } as unknown as ConnectorDef, "team", () => "fam.default.api_key")).toBe("team");
  });

  it("a profile on another declared host than its key's owner gets its own limiter: the windows never switch back and forth", async () => {
    const clock = fakeClock();
    const conn = CONN(`limits: { enforce: "10/s", hosts: { default: "1/s" } }\n`).replace("  paper: { host: paper }\n", "  paper: { host: paper }\n  live: { host: default }\n");
    const core = await testCore({ clock, user: { "fam.yaml": conn }, secrets: { "fam.default.api_key": KEY } });
    for (const [path, account] of [["/a", undefined], ["/b", undefined], ["/c", "live"], ["/d", undefined], ["/e", undefined]] as const) {
      expect(await core.pipeline.call({ connector: "fam", method: "GET", path, ...(account ? { account } : {}) }, GET)).toMatchObject({ ok: true });
    }
    // default: 10/s, four calls 0.1 s apart (even pacing); live: 1/s, its first call did not wait.
    expect(clock.slept).toEqual([100, 100, 100]);
    clock.slept.length = 0;
    await core.pipeline.call({ connector: "fam", method: "GET", path: "/f", account: "live" }, GET);
    expect(clock.slept).toEqual([800]);   // live's own 1/s, counted from its call at /c 0.2 s earlier
    // describe shows each limiter with its own windows (reading usage does not switch them either)
    const described = await describeTool(core).handler({ connector: "fam" }, { session: { info: TEST_SESSION } } as never);
    const usage = (described as unknown as { data: { limits: { usage: Record<string, Array<{ limit?: string; shared_with?: string }>> } } }).data.limits.usage;
    expect([usage.default![0]!.limit, usage.live![0]!.limit, usage.live![0]!.shared_with]).toEqual(["10/1s", "1/1s", "default"]);
    await core.pipeline.call({ connector: "fam", method: "GET", path: "/g" }, GET);
    expect(clock.slept).toEqual([800]);   // /g on default did not wait: the windows never switched
  });

  it("a profile borrowing the default key shares the default's limiter; one with its own key has its own; usage shows it", async () => {
    const clock = fakeClock();
    const core = await testCore({
      clock, user: { "fam.yaml": CONN(`limits: { enforce: "1/s" }
`) },
      secrets: { "fam.default.api_key": KEY, "fam.team.note": "x", "fam.solo.api_key": "fakeSoloKey123456" },
    });
    await core.pipeline.call({ connector: "fam", method: "GET", path: "/a" }, GET);
    await core.pipeline.call({ connector: "fam", method: "GET", path: "/b", account: "team" }, GET);
    expect(clock.slept).toEqual([1000]);
    await core.pipeline.call({ connector: "fam", method: "GET", path: "/c", account: "solo" }, GET);
    expect(clock.slept).toEqual([1000]);
    const described = await describeTool(core).handler({ connector: "fam" }, { session: { info: TEST_SESSION } } as never);
    const usage = (described as unknown as { data: { limits: { usage: Record<string, Array<{ used?: number; shared_with?: string }>> } } }).data.limits.usage;
    expect([usage.default![0]!.used, usage.team![0]!.used, usage.solo![0]!.used]).toEqual([1, 1, 1]);
    expect([usage.default![0]!.shared_with, usage.team![0]!.shared_with, usage.solo![0]!.shared_with]).toEqual([undefined, "default", undefined]);
  });

  it("a read retry takes a limiter slot again, also on a short window", async () => {
    const clock = fakeClock();
    let n = 0;
    const core = await testCore({
      clock, user: { "fam.yaml": CONN(`limits: { enforce: "1/5s" }
`) }, secrets: { "fam.default.api_key": KEY },
      respond: () => (n++ === 0 ? { status: 503, json: {} } : { status: 200, json: { ok: 1 } }),
    });
    expect(await core.pipeline.call({ connector: "fam", method: "GET", path: "/a" }, GET)).toMatchObject({ ok: true });
    expect(clock.slept).toEqual([1200, 3800]);     // the retry wait, then the rest of the 5 s window
  });
});
