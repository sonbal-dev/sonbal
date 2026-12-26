// A notice whose text stands in a file attached to it: the read says which file to read.
import { expect, it } from "vitest";
import { attachedText } from "../../src/web/attached-text.js";

const link = (name: string, url: string): string => `-   [${name}](${url})`;

it("a notice with no text of its own names the file that has it, the kind that reads best first", () => {
  const said = attachedText(["# Bond Issuance Plan, Jan 2027", "2026.12.24", "Attachment", link("Plan\\_Jan. 2027.hwp", "https://b.example/f/a.hwp"), link("Plan\\_Jan. 2027.pdf", "https://b.example/f/b.pdf"), "\\* Please refer to the attached file."].join("\n\n"));
  expect(said).toContain('read_url({url: "https://b.example/f/b.pdf"})');
  expect(said).toContain("2 files");
  // Links with a title, and ones that lead nowhere, are no text either.
  const titled = Array.from({ length: 9 }, (_, i) => `[Related notice number ${i} of the bank](https://b.example/n/${i} "새창")`).join(" ");
  expect(attachedText(`# Plan\n\nAttachment\n\n${link("a.pdf", "https://b.example/f/b.pdf")}\n\n${titled}\n\n![A long description of a picture that says what is on it](https://b.example/p.png)`)).toContain("b.pdf");
  // The kind of a file may stand in its name only, not in its address.
  expect(attachedText(`# 보도자료\n\n첨부파일\n\n${link("보도자료.hwpx", "https://k.example/download.do?fileId=1&tbl=GMN")}`)).toContain("download.do?fileId=1&tbl=GMN");
});

it("a page with text of its own, one with no word of an attachment, and a shelf of many files say nothing", () => {
  const files = `첨부파일\n\n${link("표.pdf", "https://k.example/a.pdf")}`;
  expect(attachedText(`# 공지\n\n${"이번 개편으로 공공충전요금 체계는 기존 두 단계에서 다섯 단계로 나뉘며 완속 구간의 요금은 내립니다. ".repeat(8)}\n\n${files}`)).toBeUndefined();
  expect(attachedText(`# 회사 소개\n\n${link("소개서.pdf", "https://k.example/a.pdf")}`)).toBeUndefined();
  expect(attachedText(`# 자료실\n\n첨부\n\n${Array.from({ length: 30 }, (_, i) => link(`${i}.pdf`, `https://k.example/${i}.pdf`)).join("\n")}`)).toBeUndefined();
  expect(attachedText("# 공지\n\n첨부파일 없음")).toBeUndefined();
});
