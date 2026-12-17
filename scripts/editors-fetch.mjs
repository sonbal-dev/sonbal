// Dev only: downloads pinned builds of real code editors into test/.cache/editors/ (git-ignored) for the browser tools'
// end-to-end test (setEditorText on Monaco, CodeMirror 6 and CodeMirror 5 pages, test/fixtures/browser-tools-pages.ts).
// Each tarball's sha512 integrity is checked. CodeMirror 6 ships as ES modules, so its packages are bundled here with
// esbuild into one script that sets window.CM6 = { EditorView, EditorState }.
//   node scripts/editors-fetch.mjs
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "fflate";
import { build } from "esbuild";

/** name, version, sha512 integrity (from the npm registry at the time of pinning). */
export const EDITORS = {
  "monaco-editor": ["0.52.2", "sha512-GEQWEZmfkOGLdd3XK8ryrfWz3AIP8YymVXiPHEdewrUq7mh0qrKrfHLNCXcbB6sTnMLnOZ3ztSiKcciFUkIJwQ=="],
  codemirror: ["5.65.18", "sha512-Gaz4gHnkbHMGgahNt3CA5HBk5lLQBqmD/pBgeB4kQU6OedZmqMBjlRF0LSrp2tJ4wlLNPm2FfaUd1pDy0mdlpA=="],
  "@codemirror/view": ["6.44.2", "sha512-7yxTh7+iCbxIV9QCJAVlkYjWV/TCHD0zmLIaIR3NOb47YpCWwVUuFUnHwkRC3z+8cXNgeJzrCy4QtlR3fVt5kg=="],
  "@codemirror/state": ["6.7.6", "sha512-kAz+AncRtKuIknedxT1bq4XwXv4UowhbkHU1myPrtVb/jZtImWuV5BXzv5vK6i3kYACsdiZiQKFQQ5Mq7elW8w=="],
  "style-mod": ["4.1.2", "sha512-wnD1HyVqpJUI2+eKZ+eo1UwghftP6yuFheBqqe+bWCotBjC2K1YnteJILRMs3SM4V/0dLEW1SC27MWP5y+mwmw=="],
  "w3c-keyname": ["2.2.8", "sha512-dpojBhNsCNN7T82Tm7k26A6G9ML3NkhDsnw9n/eoxSRlVBB4CEtIQ/KTCLI2Fwf3ataSXRhYFkQi3SlnFwPvPQ=="],
  crelt: ["1.0.6", "sha512-VQ2MBenTq1fWZUH9DJNGti7kKv6EeAuYr3cLwxUWhIu1baTaXh4Ib5W2CqHVqib4/MqbYGJqiL3Zb8GJZr3l4g=="],
  "@marijn/find-cluster-break": ["1.0.2", "sha512-l0h88YhZFyKdXIFNfSWpyjStDjGHwZ/U7iobcK1cQQD8sejsONdQtTVU+1wVN1PBw40PiiHB1vA5S7VTfQiP9g=="],
};

const out = new URL("../test/.cache/editors/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

/** Files of an uncompressed ustar archive (regular files only), by name without the leading "package/". */
function tarFiles(buf) {
  const files = new Map();
  let longName;
  for (let at = 0; at + 512 <= buf.length;) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const text = (from, len) => new TextDecoder().decode(h.subarray(from, from + len)).replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12).trim() || "0", 8);
    const body = buf.subarray(at + 512, at + 512 + size);
    const type = h[156];
    if (type === 0x4c) longName = new TextDecoder().decode(body).replace(/\0.*$/s, "");   // GNU long name
    else {
      const name = longName ?? (text(345, 155) && text(257, 5) === "ustar" ? `${text(345, 155)}/${text(0, 100)}` : text(0, 100));
      longName = undefined;
      if (type === 0x30 || type === 0) files.set(name.replace(/^[^/]+\//, ""), body);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function fetchPackage(name, [version, integrity]) {
  const base = name.startsWith("@") ? name.split("/")[1] : name;
  const url = `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== integrity) throw new Error(`${url}: integrity mismatch`);
  return tarFiles(gunzipSync(bytes));
}

/** `name` (a tar entry, "/" separated) under `dir`; throws for an entry that would land outside it ("..", an absolute path). */
export function inside(dir, name) {
  const root = resolve(dir);
  const to = resolve(root, ...name.split("/"));
  const rel = relative(root, to);
  if (name.includes("\0") || rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`tar entry ${JSON.stringify(name)} would be written outside ${root}`);
  return to;
}

function write(dir, files, keep = () => true) {
  let n = 0;
  for (const [name, body] of files) {
    if (!keep(name)) continue;
    const to = inside(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
    n++;
  }
  return n;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Monaco: its minified AMD build (min/vs, loader.js and editor.main).
const monaco = await fetchPackage("monaco-editor", EDITORS["monaco-editor"]);
console.log(`ok monaco-editor ${EDITORS["monaco-editor"][0]}: ${write(join(out, "monaco"), monaco, (n) => n.startsWith("min/vs/"))} files`);

// CodeMirror 5: one script and its stylesheet.
const cm5 = await fetchPackage("codemirror", EDITORS.codemirror);
write(join(out, "cm5"), cm5, (n) => n === "lib/codemirror.js" || n === "lib/codemirror.css");
console.log(`ok codemirror ${EDITORS.codemirror[0]}`);

// CodeMirror 6: the packages in a node_modules layout, bundled into one script.
const nm = join(out, "cm6-src", "node_modules");
for (const name of ["@codemirror/view", "@codemirror/state", "style-mod", "w3c-keyname", "crelt", "@marijn/find-cluster-break"]) {
  write(join(nm, ...name.split("/")), await fetchPackage(name, EDITORS[name]));
}
const entry = join(out, "cm6-src", "entry.js");
writeFileSync(entry, 'import { EditorView } from "@codemirror/view";\nimport { EditorState } from "@codemirror/state";\nwindow.CM6 = { EditorView, EditorState };\n');
await build({ entryPoints: [entry], bundle: true, format: "iife", outfile: join(out, "cm6", "cm6.js"), logLevel: "warning", absWorkingDir: join(out, "cm6-src") });
console.log(`ok @codemirror/view ${EDITORS["@codemirror/view"][0]}, @codemirror/state ${EDITORS["@codemirror/state"][0]} (bundled)`);
