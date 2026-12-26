// A DART filing is read as its list of parts, each with the address of its text.
import { describe, expect, it } from "vitest";
import { dartDocument, dartFiling, isDartFiling } from "../../src/web/convert/dart.js";

const node = (n: number, text: string, ele: number, length: number): string => `var node${n} = {};
  node${n}['text'] = "${text}";
  node${n}['id'] = "${ele}";
  node${n}['rcpNo'] = "20260515000001"; node${n}['dcmNo'] = "113"; node${n}['eleId'] = "${ele}"; node${n}['offset'] = "9${ele}"; node${n}['length'] = "${length}"; node${n}['dtd'] = "dart4.xsd";
  node${n}['tocNo'] =  "${ele}";  //comment
`;
const url = "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260515000001";
const page = (nodes: string): string => `<html><head><title>Example/Report/2026.05.15</title></head><body><select>
  <option value="null">+Pick+</option><option value="rcpNo=20260515000001" selected title="r"> 2026.05.15&nbsp; Report</option>
  <option value="rcpNo=20260515000001&amp;dcmNo=114">Audit report</option><option value="rcpNo=20260714000002" title="x">
     2026.07.14&nbsp; Annual report </option><option value="rcpNo=20260714000002">again</option></select><script>${nodes}</script></body></html>`;

describe("a DART filing", () => {
  it("lists its parts by depth with their own addresses, and the other documents once", () => {
    const f = dartFiling(page(node(1, "I. Company", 3, 700) + node(2, "1. Overview [a] &amp; b", 4, 17811) + node(1, "II. Business", 5, 90)), url)!;
    expect(f).toMatchObject({ title: "Example/Report/2026.05.15", parts: 3 });
    expect(f.markdown).toContain([
      "- [I. Company](https://dart.fss.or.kr/report/viewer.do?rcpNo=20260515000001&dcmNo=113&eleId=3&offset=93&length=700&dtd=dart4.xsd) (700 bytes)",
      "  - [1. Overview \\[a\\] & b](https://dart.fss.or.kr/report/viewer.do?rcpNo=20260515000001&dcmNo=113&eleId=4&offset=94&length=17811&dtd=dart4.xsd) (17,811 bytes)",
      "- [II. Business]",
    ].join("\n"));
    expect(f.markdown).toContain("pdf/download/main.do?rcp_no=20260515000001&dcm_no=113");
    expect(f.markdown.split("## Other documents of this filing\n\n")[1]).toBe([
      "- [Audit report](https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260515000001&dcmNo=114)", "- [2026.07.14 Annual report](https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260714000002)",
    ].join("\n"));
  });
  it("a page without the list, or with one it does not know, is read as before", () => {
    expect(dartFiling(page(""), url)).toBeUndefined();
    expect(dartFiling(page(`node1['text'] = "x";`), url)).toBeUndefined();
  });
  it("a filing of one document gives the address of its text, not the calls that carry variables", () => {
    const call = `if (t) { viewDoc(original.rcpNo, original.dcmNo, original.eleId); }\n viewDoc("20261029800101", "11632157", "0", "0", "0", "HTML", "");\n function viewDoc(rcpNo, dcmNo) {}`;
    expect(dartFiling(page(call), url)).toBeUndefined();
    expect(dartDocument(page(call))).toBe("https://dart.fss.or.kr/report/viewer.do?rcpNo=20261029800101&dcmNo=11632157&eleId=0&offset=0&length=0&dtd=HTML");
    expect(dartDocument(page("viewDoc(a, b, c);"))).toBeUndefined();
  });
  it("only the filing's viewer page", () => {
    expect(isDartFiling(url)).toBe(true);
    for (const u of ["https://dart.fss.or.kr/dsaf001/main.do", "https://dart.fss.or.kr/report/viewer.do?rcpNo=1", "https://dart.fss.or.kr.evil.test/dsaf001/main.do?rcpNo=1", "x"]) expect(isDartFiling(u)).toBe(false);
  });
});
