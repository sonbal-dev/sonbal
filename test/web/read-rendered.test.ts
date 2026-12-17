// readRendered (B2 Task 18): the conversion read_url applies to a page a browser rendered, for a page that is already
// there (a control tab's snapshot). Same Markdown as read_url's render path for the same HTML, frames in place; the
// page's signals are notes, not failures.
import { describe, expect, it } from "vitest";
import { readRendered, readUrl, type ReadArgs } from "../../src/web/read.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const URL_ = "https://blog.example.com/someone/123";
const FRAME_URL = "https://blog.example.com/PostView?blogId=someone&logNo=123";
const SENT = "This sentence is long enough to count as text of the page, and it goes on for a while. ";
const OUTER = `<!DOCTYPE html><html><head><title>Someone's blog</title></head><body><article><h1>A table and a frame</h1>`
  + `${Array.from({ length: 4 }, (_, i) => `<p>${SENT}${i}</p>`).join("")}`
  + `<table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>apples</td><td>3</td></tr><tr><td>pears</td><td>5</td></tr></tbody></table>`
  + `<iframe src="${FRAME_URL}"></iframe></article></body></html>`;
const FRAME = `<html><head><title>Post</title></head><body><p>FRAME TEXT ${SENT}</p></body></html>`;
const frames = [{ url: FRAME_URL, html: FRAME }];

const args = (extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url: URL_, render: "always", via: "local", mode: "full", images: "links", max_images: 3, fresh: true, ...extra });

class Fake implements Renderer {
  readonly id = "local";
  readonly label = "this computer's browser";
  constructor(private readonly result: (req: RenderRequest) => RenderResult) {}
  async render(req: RenderRequest): Promise<RenderResult> { return this.result(req); }
}
const rendered = (html: string, extra: Partial<RenderResult> = {}): RenderResult => ({ final_url: URL_, status: 200, challenge: "none", kind: "html", html, ...extra });

describe("readRendered", () => {
  it("gives the same Markdown as read_url's render path for the same HTML: the table, the frame in place", async () => {
    const core = await testCore({ renderers: [new Fake(() => rendered(OUTER, { frames }))] });
    const viaReadUrl = await readUrl(core, args(), TEST_SESSION);
    const direct = await readRendered(core, rendered(OUTER, { frames }), args(), TEST_SESSION);
    expect(direct.markdown).toBe(viaReadUrl.markdown);
    expect(direct.markdown).toContain("| apples | 3 |");
    expect(direct.markdown).toContain("FRAME TEXT");
    expect(direct).toMatchObject({ final_url: URL_, format: "html", title: "Someone's blog" });
    await core.close();
  });

  it("answers the image list and honours images: none, like read_url", async () => {
    const withImg = OUTER.replace("<table>", '<p><img src="/a.png" alt="a picture"></p><table>');
    const core = await testCore({ renderers: [new Fake(() => rendered(withImg))] });
    const a = await readRendered(core, rendered(withImg), args(), TEST_SESSION);
    expect(a.images).toEqual(["https://blog.example.com/a.png"]);
    const none = await readRendered(core, rendered(withImg), args({ images: "none" }), TEST_SESSION);
    expect(none.images).toBeUndefined();
    expect(none.markdown).not.toContain("a.png");
    await core.close();
  });

  it("a sign-in page is read, with a note, not failed (the tab is what the user sees)", async () => {
    const login = '<html><body><form><label>Member ID</label><input name="id"><input type="password" name="pw"></form></body></html>';
    const core = await testCore();
    const r = await readRendered(core, rendered(login), args(), TEST_SESSION);
    expect(r.notes.join(" ")).toMatch(/sign-in/i);
    await core.close();
  });

  it("a page with no text and no images fails as read_url's does", async () => {
    const core = await testCore();
    await expect(readRendered(core, rendered("<html><body><div></div></body></html>"), args(), TEST_SESSION)).rejects.toMatchObject({ cause: "upstream_error" });
    await core.close();
  });

  it("a rendered answer with neither a page nor a file is refused", async () => {
    const core = await testCore();
    await expect(readRendered(core, { final_url: URL_, status: 200, challenge: "none", kind: "html" }, args(), TEST_SESSION)).rejects.toMatchObject({ cause: "upstream_error" });
    await core.close();
  });
});
