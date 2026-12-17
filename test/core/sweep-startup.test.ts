// Core start removes the temp files that a killed process left next to durable state files, in every state folder.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";

describe("startup sweep of leftover temp files", () => {
  it("covers state, state/kv and state/server", async () => {
    const home = tmpHome();
    const folders = [home.state, join(home.state, "kv"), join(home.state, "server")];
    const leftovers = folders.map((d) => { mkdirSync(d, { recursive: true }); const f = join(d, "x.json.999999.0a1b2c3d.tmp"); writeFileSync(f, "x"); return f; });
    const core = await testCore({ home });
    try {
      for (const f of leftovers) expect(existsSync(f), f).toBe(false);
    } finally { await core.close(); }
  });
});
