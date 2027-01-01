// read_image: one image from the web as an MCP image block (design 5.2). The fetch and its checks are src/web/image.ts.
import type { Core } from "../../core/index.js";
import { stamp } from "../../core/time.js";
import { fetchImage, IMAGE_MAX_BYTES, IMAGE_TYPES } from "../../web/image.js";
import { IMAGE_MAX_SIDE } from "../../web/image-fit.js";
import type { ToolSpec } from "../toolset.js";
import { webFailure } from "./read-url.js";

export function readImageTool(core: Core): ToolSpec {
  return {
    name: "read_image",
    description: `Fetch one image (${IMAGE_TYPES}) at an http(s) address and return it as an image block (a JPEG or PNG over ${IMAGE_MAX_SIDE} px on its long side is shrunk; at most ${IMAGE_MAX_BYTES / 1_000_000} MB), `
      + "so you can look at charts, tables or figures. Anything else is refused with its format and size (read_url reads pages and documents).",
    input: { url: { type: "string", required: true, description: "http(s) address of the image." } },
    readOnly: true,
    auditArgs: ["url"],
    async handler(a, t) {
      try {
        const i = await fetchImage(core, String(a.url), t.session.info, { browser: true });
        return {
          ok: true, source: "web", final_url: i.final_url, retrieved_at: stamp(core.clock.now(), core.config.get().timezone), steps: i.steps,
          data: `${i.mime}, ${i.bytes.length} bytes`,
          _images: [{ mime: i.mime, base64: Buffer.from(i.bytes).toString("base64") }],
        };
      } catch (e) {
        return webFailure(e);
      }
    },
  };
}
