import { afterAll } from "vitest";
import { removeTmpDirs } from "./tmp-dir.js";

// Registered first, so with vitest's default "stack" order for after-hooks it runs after the file's own afterAll hooks.
afterAll(removeTmpDirs);

// Tests stay on this computer. A core with the built-in connectors asks its remote MCP servers for their tools as it
// starts: hundreds of tests did so at other people's services on every run. Local servers are reached as ever.
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://127.0.0.1");
  const local = !/^https?:$/.test(url.protocol) || /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname) || url.hostname.endsWith(".localhost");
  return local ? real(input, init) : Promise.reject(new TypeError(`fetch failed: tests do not leave this computer (${url.hostname})`));
};
