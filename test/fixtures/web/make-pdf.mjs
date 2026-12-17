// Writes one-page.pdf: a minimal hand-built PDF with the text "Sonbal PDF fixture".
// Run: node test/fixtures/web/make-pdf.mjs   (no third-party content, output is deterministic)
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const stream = "BT /F1 18 Tf 72 720 Td (Sonbal PDF fixture) Tj ET";
const objects = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
];

let out = "%PDF-1.4\n";
const offsets = [];
objects.forEach((body, i) => {
  offsets.push(out.length);
  out += `${i + 1} 0 obj\n${body}\nendobj\n`;
});
const xref = out.length;
out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

writeFileSync(fileURLToPath(new URL("./one-page.pdf", import.meta.url)), Buffer.from(out, "latin1"));
