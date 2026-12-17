// A stdio MCP server for tests. FIXTURE_MODE: normal | fail_start | garbage (any tool call writes non-JSON to stdout
// and exits). Tools: echo (read), add, image, fail (isError), progress, sleep, crash, add_tool, env, many_lines.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const mode = process.env.FIXTURE_MODE ?? "normal";
process.stderr.write(`fixture started (${mode})\n`);
if (mode === "fail_start") { process.stderr.write("boom: cannot start\n"); process.exit(1); }

const server = new McpServer({ name: "fixture", version: "1.0.0" });
const guard = () => { if (mode === "garbage") { process.stdout.write("this is not json\n"); process.exit(3); } };
const text = (t) => ({ content: [{ type: "text", text: t }] });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

server.registerTool("echo", { description: "Echo text back", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
  async ({ text: t }) => { guard(); return text(t); });
server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() } },
  async ({ a, b }) => { guard(); return { ...text(String(a + b)), structuredContent: { sum: a + b } }; });
server.registerTool("image", { description: "A 1x1 image", annotations: { readOnlyHint: true } },
  async () => ({ content: [{ type: "text", text: "pixel" }, { type: "image", data: PNG, mimeType: "image/png" }] }));
server.registerTool("fail", { description: "Always fails" }, async () => ({ isError: true, content: [{ type: "text", text: "the fixture failed on purpose" }] }));
server.registerTool("progress", { description: "Reports progress three times", annotations: { readOnlyHint: true } }, async (extra) => {
  const token = extra._meta?.progressToken;
  for (let i = 1; i <= 3; i++) {
    await new Promise((r) => setTimeout(r, 30));
    if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: 3, message: `step ${i}` } });
  }
  return text("done");
});
server.registerTool("sleep", { description: "Waits ms milliseconds", inputSchema: { ms: z.number() }, annotations: { readOnlyHint: true } },
  async ({ ms }, extra) => {
    await new Promise((resolve) => { const t = setTimeout(resolve, ms); extra.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }); });
    return text(`slept ${ms}`);
  });
server.registerTool("crash", { description: "Exits the process" }, async () => { process.exit(2); });
server.registerTool("add_tool", { description: "Registers a tool named extra" }, async () => {
  server.registerTool("extra", { description: "Added later", annotations: { readOnlyHint: true } }, async () => text("extra"));
  return text("added");
});
server.registerTool("env", { description: "Returns an environment variable", inputSchema: { name: z.string() }, annotations: { readOnlyHint: true } },
  async ({ name }) => text(process.env[name] ?? "(unset)"));
server.registerTool("many_lines", { description: "Writes n lines to stderr", inputSchema: { n: z.number() } },
  async ({ n }) => { for (let i = 0; i < n; i++) process.stderr.write(`line ${i} ${process.env.SECRET_ECHO ?? ""}\n`); return text("ok"); });

await server.connect(new StdioServerTransport());
