import { describe, expect, it } from "vitest";
import { decodeText } from "../../src/web/charset.js";
import { portalFile } from "../../src/web/convert/portal.js";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { BUILTIN_RULES } from "../../src/web/builtin-rules.js";
import { parse } from "yaml";

const OCTETS = "application/octet-stream;charset=UTF-8";
/** "순위,역명\n1,잠실\n" in CP949. */
const CSV = Buffer.from("bcf8c0a72cbfaab8ed0a312cc0e1bdc70a", "hex");

describe("the open data portal's files", () => {
  it("old Korean text that is called utf-8 is read as what it is; other text with stray bytes stays", () => {
    expect(decodeText(CSV, OCTETS, false)).toBe("순위,역명\n1,잠실\n");
    expect(decodeText(CSV, "text/csv", false)).toBe("순위,역명\n1,잠실\n");
    expect(decodeText(Buffer.from("순위,역명", "utf8"), OCTETS, false)).toBe("순위,역명");
    // An English page with a Windows apostrophe: "it\x92s" would be a rare Korean syllable.
    for (const type of ["text/html; charset=utf-8", "text/plain"]) expect(decodeText(Buffer.from("it\x92s here", "latin1"), type, false)).toBe("it\uFFFDs here");
  });

  it("the number the download button gets leads to the file", () => {
    const step = "https://www.data.go.kr/tcs/dss/selectFileDataDownload.do?publicDataPk=1&publicDataDetailPk=uddi%3Aa&fileDetailSn=1";
    expect(portalFile(step, { status: true, atchFileId: "FILE_7", fileDetailSn: "2" })).toBe("https://www.data.go.kr/cmm/cmm/fileDownload.do?atchFileId=FILE_7&fileDetailSn=2");
    expect(portalFile(step, { status: false, atchFileId: null })).toBeUndefined();
    expect(portalFile("https://api.test/tcs/dss/selectFileDataDownload.do", { status: true, atchFileId: "FILE_7" })).toBeUndefined();
  });

  it("a dataset's page has the file's address in place of its button", () => {
    const { extract } = parse(BUILTIN_RULES.data_go_kr!) as { extract: Record<string, unknown> };
    const html = `<html><body><div id="wrap"><div class="contents data"><h1 class="h-tit">승하차순위</h1><button type="button" onclick="fileDetailObj.fn_fileDataDown('15044250',
        'uddi:80cf-61',
        '','1', '2'
        )"> 다운로드 <i></i></button><button onclick="fn_other()">미리보기</button><p>${"서울교통공사의 일평균 승하차순위입니다. ".repeat(10)}</p></div></div></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://www.data.go.kr/data/15044250/fileData.do", mode: "article", select: { ...extract } as never });
    expect(markdown).toContain("[다운로드](https://www.data.go.kr/tcs/dss/selectFileDataDownload.do?publicDataPk=15044250&publicDataDetailPk=uddi%3A80cf-61&fileDetailSn=1)");
    expect(markdown).not.toMatch(/\[미리보기\]\(/);
  });
});
