// An API that answers an error with an HTML page (a firewall, gateway or proxy page) instead of its own answer: the
// envelope carries the page's title and a short piece of its text, not the HTML, and says what to try next.
import { describe, expect, it } from "vitest";
import { ECHO, ECHO2, GET, testCore } from "../helpers/test-core.js";

const STYLE = `<style>${".x{color:red}".repeat(4000)}</style>`;
const WAF_PAGE = `<!DOCTYPE html><html><head><title>Request Rejected</title>${STYLE}<script>var a=1;</script></head>
<body><div class="waf-block"><h1>Request Rejected</h1><p>The requested URL was rejected. Please consult with your administrator.</p>
<p>Your support ID is: 1234567890</p><img src="/waf-block.png"></div></body></html>`;

async function core(status: number, text: string, headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" }) {
  return testCore({
    user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, secrets: { "echo.default.token": "fakeEchoToken123456" },
    respond: (r) => (r.url.hostname === "echo.test" ? { status, headers, text } : undefined),
  });
}

describe("an HTML error page from an API", () => {
  it("carries the title and a short text, no HTML, with next steps and alternatives", async () => {
    const c = await core(502, WAF_PAGE);
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", http_status: 502 });
    expect(env.error).toBe("HTTP 502 from echo: an HTML page (\"Request Rejected\") instead of the API's answer");
    const data = env.data as { page_title: string; page_text: string };
    expect(data.page_title).toBe("Request Rejected");
    expect(data.page_text).toContain("The requested URL was rejected.");
    expect(data.page_text).not.toMatch(/[<>]|color:red|var a/);
    expect(data.page_text.length).toBeLessThanOrEqual(300);
    expect(env.alternatives).toEqual(["echo2"]);
    const next = env.next_steps as string[];
    expect(next.join(" ")).toMatch(/firewall or gateway/);
    expect(next.join(" ")).toMatch(/other parameters/);
  });

  it("a 404 page says the path may not exist, not that the request was filtered", async () => {
    const c = await core(404, "<html><head><title>Service</title></head><body><p>Service Endpoint not found.</p></body></html>");
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env.error).toBe("HTTP 404 from echo: an HTML page (\"Service\") instead of the API's answer");
    const next = (env.next_steps as string[]).join(" ");
    expect(next).toMatch(/GET https?:\/\/echo\.test\/v1\/items may not exist/);
    expect(next).toMatch(/describe\(echo\)/);
    expect(next).not.toMatch(/filtered/);
  });

  it("a page without a title still gives its text", async () => {
    const c = await core(503, "<html><body><p>Service Unavailable</p></body></html>");
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env.error).toBe("HTTP 503 from echo: an HTML page instead of the API's answer");
    expect(env.data).toEqual({ page_text: "Service Unavailable" });
  });

  it("a JSON or plain-text error is left as it was", async () => {
    const c = await core(500, "internal error", { "content-type": "text/plain" });
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env.error).toBe("HTTP 500 from echo");
    expect(env.data).toBe("internal error");
  });
});
