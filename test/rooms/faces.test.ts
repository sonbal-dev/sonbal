// The AIs' pictures: from their apps' own sites, or the owner's.
import { describe, expect, it } from "vitest";
import { appIcon, appLink, iconLinks, pictureType, siteIcon, sitesOf } from "../../src/rooms/faces.js";
import { testCore } from "../helpers/test-core.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
const lookup = async (h: string) => [{ address: h.startsWith("inner") ? "10.0.0.1" : "93.184.216.34", family: 4 }];
const net = (pages: Record<string, string | Buffer | { to: string }>) => {
  const asked: string[] = [];
  return { asked, lookup: lookup as never, fetch: (async (u: string) => { asked.push(u); const p = pages[u]; return p === undefined ? new Response("", { status: 404 }) : typeof p === "object" && "to" in p ? new Response(null, { status: 302, headers: { location: p.to } }) : new Response(p as BodyInit); }) as unknown as typeof fetch };
};

describe("where a picture comes from", () => {
  it("knows an app by its name in any script, else by the site it signed in from", () => {
    expect(["Claude Code (Desk)", "뮤즈", "Codex", "그록봇", "Bird", "Hark Pro", "하크", "DeepSeek Harness"].map((n) => sitesOf(n)[0]?.site)).toEqual(["claude.ai", "muse.ai", "chatgpt.com", "grok.com", "bird.naver.com", "hark.com", "hark.com", "www.deepseek.com"]);
    expect(sitesOf("Helper", "helper.example")).toEqual([{ site: "helper.example" }]);
    expect(sitesOf("Bluebird helper")).toEqual([]);
  });
  it("tells a picture by its bytes", () => {
    expect([PNG, JPG, Buffer.from("<svg xmlns='x'/>"), Buffer.from("<html><svg>")].map(pictureType)).toEqual(["image/png", "image/jpeg", "image/svg+xml", undefined]);
  });
  it("takes the largest icon a page names, and not the one for a dark tab", () => {
    expect(iconLinks(`<link rel="icon" href="/s.png" sizes="32x32"><link rel='shortcut icon' href=/f.ico><link rel="apple-touch-icon" href="t.png?a=1&amp;b=2"><link rel="icon" sizes="512x512" href="/d.png" media="(prefers-color-scheme: dark)"><link rel="stylesheet" href="/x.css">`, "https://a.example/en/"))
      .toEqual(["https://a.example/en/t.png?a=1&b=2", "https://a.example/s.png", "https://a.example/f.ico"]);
  });
  it("prefers the icon of the site's own app, not of another's", async () => {
    const page = `<a href="https://apps.apple.com/kr/app/x/id42">`, answer = (sellerUrl: string) => JSON.stringify({ results: [{ sellerUrl, artworkUrl512: "https://store.example/i.jpg" }] });
    expect(appLink(page)).toBe("https://itunes.apple.com/lookup?id=42&country=kr");
    expect([appIcon(answer("https://www.a.example"), "a.example"), appIcon(answer("https://b.example"), "a.example"), appIcon("no", "a.example")]).toEqual(["https://store.example/i.jpg", undefined, undefined]);
    const n = net({ "https://a.example/": page, "https://itunes.apple.com/lookup?id=42&country=kr": answer("https://a.example"), "https://store.example/i.jpg": JPG });
    expect(await siteIcon({ site: "a.example" }, n)).toEqual(JPG);
  });
  it("follows an address on, and never into the home network", async () => {
    expect(await siteIcon({ site: "a.example" }, net({ "https://a.example/": { to: "https://www.a.example/" }, "https://www.a.example/": "<p>", "https://www.a.example/favicon.ico": PNG }))).toEqual(PNG);
    const n = net({ "https://a.example/": { to: "https://inner.example/" }, "https://inner.example/": `<link rel=icon href=/i.png>` });
    expect(await siteIcon({ site: "a.example" }, n)).toBeUndefined();
    expect(n.asked.some((u) => u.includes("inner"))).toBe(false);
  });
});

describe("an AI's picture", () => {
  it("is got before it takes part, not again, and gives way to the owner's own", async () => {
    const core = await testCore(), { rooms } = core, n = net({ "https://helper.example/favicon.ico": PNG });
    rooms.faceNet = n;
    const m = rooms.store.addMember("Helper", ["k"]); rooms.store.editMember(m.id, { site: "helper.example" });
    const idle = rooms.store.addMember("some-program", ["p"]), gone = rooms.store.addMember("Gone", ["g"]); rooms.store.editMember(gone.id, { site: "gone.example", hidden: true });
    await rooms.getFaces(); await expect.poll(() => rooms.faces.read(m.id)?.type).toBe("image/png");
    await expect.poll(() => rooms.store.member(m.id)!.face?.at).toBeDefined();
    const times = n.asked.length; await rooms.getFaces(); expect(n.asked.length).toBe(times);
    rooms.setFace(m.id, JPG); expect(rooms.faces.read(m.id)?.type).toBe("image/jpeg"); expect(rooms.store.member(m.id)!.face).toMatchObject({ own: true });
    expect(rooms.store.member(idle.id)!.face).toBeUndefined(); expect(n.asked.some((u) => u.includes("gone"))).toBe(false);   // no site known, or taken off the list
    expect(() => rooms.setFace(m.id, Buffer.from("<svg/>"))).toThrow("no picture");
    rooms.setFace(m.id); await expect.poll(() => rooms.faces.read(m.id)?.type).toBe("image/png");
    await core.close();
  });
  it("stays a letter when the site gives none", async () => {
    const core = await testCore(), { rooms } = core; rooms.faceNet = net({});
    const m = rooms.store.addMember("Helper", ["k"]); rooms.store.editMember(m.id, { site: "helper.example", on: true });
    await rooms.getFaces(); expect(rooms.store.member(m.id)!.face).toMatchObject({ none: true }); expect(rooms.faces.read(m.id)).toBeUndefined();
    await core.close();
  });
  it("is got as soon as an app connects, switched off as it is", async () => {
    const core = await testCore({ config: "rooms:\n  enabled: true\n" }), { rooms } = core; rooms.faceNet = net({ "https://hark.com/favicon.ico": PNG });
    const m = rooms.memberOf({ id: "s", client: "x", route: "remote", capabilities: {}, app: { grant: "g1", client_id: "c1", name: "Hark" } } as never, true)!;
    expect(m.on).toBe(false); await expect.poll(() => rooms.faces.read(m.id)?.type).toBe("image/png");
    await core.close();
  });
});
