// read_image where the site cuts a program's request off or refuses it, and the user's browser gets the picture (용인시청, 2026-12-31).
import { expect, it } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import { fetchImage } from "../../src/web/image.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
const URL_ = "https://city.example.test/webcontent/table.png";
const reset = async (): Promise<never> => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }); };
async function core(answer: (req: RenderRequest) => RenderResult, fetch: () => Promise<Response> = reset) {
  const calls: string[] = [];
  const browser = { id: "extension", label: "your Chrome", authoritative: true, render: async (req: RenderRequest) => { calls.push(req.url); return answer(req); } } as unknown as Renderer;
  return { calls, core: await testCore({ fetch: fetch as never, renderers: () => [browser] }) };
}
const file = (req: RenderRequest): RenderResult => ({ final_url: req.url, status: 200, challenge: "none", kind: "file", file: { name: "table.png", mime: "image/png", bytes: PNG } }) as RenderResult;

it("a picture the site gives browsers only is taken through the user's browser", async () => {
  const t = await core(file), i = await fetchImage(t.core, URL_, TEST_SESSION, { browser: true });
  expect(i.mime).toBe("image/png"); expect(i.bytes).toEqual(PNG); expect(t.calls).toEqual([URL_]);
  expect(i.steps.map((s) => [s.step, s.ok])).toEqual([["fetch", false], ["render", true]]);
  const refused = await core(file, async () => new Response("<html><body><h1>Forbidden</h1></body></html>", { status: 403, headers: { "content-type": "text/html" } }));
  expect((await fetchImage(refused.core, URL_, TEST_SESSION, { browser: true })).mime).toBe("image/png");
});
it("the first failure stands where the browser has no picture either, and none is asked without the option or for a missing one", async () => {
  const t = await core((req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: "<html><body><p>nothing</p></body></html>" }) as RenderResult);
  const e = await fetchImage(t.core, URL_, TEST_SESSION, { browser: true }).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError); expect((e as SonbalError).message).toContain("reset"); expect(t.calls).toHaveLength(1);
  await expect(fetchImage(t.core, URL_, TEST_SESSION)).rejects.toThrow("reset"); expect(t.calls).toHaveLength(1);
  const gone = await core(file, async () => new Response("", { status: 404 }));
  await expect(fetchImage(gone.core, URL_, TEST_SESSION, { browser: true })).rejects.toThrow("404"); expect(gone.calls).toHaveLength(0);
});
