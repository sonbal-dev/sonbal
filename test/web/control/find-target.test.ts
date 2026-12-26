import { describe, expect, it } from "vitest";
import { withoutRepeats } from "../../../src/mcp/tools/browser/browser.js";
import { parseCommand } from "../../../src/web/control/engines/ab-command.js";
import { asMeant, chooseName, chooseTarget, exactFirst, parseFind } from "../../../src/web/control/find-target.js";

describe("find: the element meant", () => {
  it("the same words come before more words, whatever their case, and several are counted", () => {
    expect(chooseName(["Save as draft", "Save"], "Save")).toEqual({ name: "Save", same: 1, others: [] });
    expect(chooseName(["Submit order", "Submit"], "submit")).toEqual({ name: "Submit", same: 1, others: [] });
    expect(chooseName(["Delete", "Delete", "Delete all"], "Delete")).toEqual({ name: "Delete", same: 2, others: [] });
    expect(chooseName(["Save as draft", "Save and close", "Open"], "save")).toEqual({ name: "Save as draft", same: 1, others: ["Save and close"] });
    expect(chooseName(["Open"], "Save")).toBeUndefined();
    // A page number is a whole number.
    expect(chooseName(["Open API 52", "1566-0025", "Page 2"], "2")).toEqual({ name: "Page 2", same: 1, others: [] });
    expect(chooseName(["Open API 52"], "2")).toBeUndefined();
  });

  it("a name that differs only in its spacing is the same name, when nothing has it as it was given", async () => {
    expect(chooseName(["공지사항", "관람안내"], "관람 안내")).toEqual({ name: "관람안내", same: 1, others: [] });
    expect(chooseName(["Login help", "Login"], "Log in")).toEqual({ name: "Login", same: 1, others: [] });
    expect(chooseName(["관람안내", "관람 안내"], "관람 안내")!.name).toBe("관람 안내");
    const asked: string[] = [];
    const ts = { session: { textFilter: () => undefined, command: async (_t: number, _m: string, p: { expression: string }) => { asked.push(p.expression); return { result: { value: asked.length === 1 ? null : { css: "#v", kind: "link", text: "관람안내", same: 1 } } }; } } };
    const got = await chooseTarget(ts as never, 1, parseFind(["find", "text", "관람 안내", "click"])!, 1_000);
    expect(got).toMatchObject({ argv: ["click", "#v"], chosen: 'link "관람안내"' });
    expect(asked[0]).toContain('replace(/\\s+/g, " ").trim()');
    expect(asked[1]).toContain('replace(/\\s+/g, "").toLowerCase()');
  });

  it("reads a find line; a locator or flag it does not know is left to the engine", () => {
    expect(parseFind(["find", "role", "button", "click", "--name", "Save"])).toEqual({ locator: "role", value: "button", action: "click", name: "Save", exact: false });
    expect(parseFind(["find", "label", "Email", "fill", "a@b.c"])).toEqual({ locator: "label", value: "Email", action: "fill", text: "a@b.c", exact: false });
    expect(parseFind(["find", "text", "Go"])).toMatchObject({ action: "click" });
    expect(parseFind(["find", "nth", "2", ".card", "hover"])).toBeUndefined();
    expect(parseFind(["find", "text", "Go", "click", "--what"])).toBeUndefined();
  });
});

describe("a snapshot without its repeats", () => {
  it("line breaks and indents inside a name become one space; a backslash of its own stays", () => {
    expect(withoutRepeats('- generic "A \\n  \\n\\t  B" [ref=e1]\n  - link "C:\\\\new" [ref=e2]')).toBe('- generic "A B" [ref=e1]\n  - link "C:\\\\new" [ref=e2]');
  });

  it("a cell's hint goes when its row or the line above it says the same; a hint nothing says stays", () => {
    expect(withoutRepeats([
      '- row "Select row 1 Jon Snow" [ref=e1]', '  - gridcell [ref=e2] hint="in:1 Jon Snow" clickable', '    - checkbox "Pick" [ref=e3] hint="name:pick; in:1 Jon Snow"',
      '- button "Edit" [ref=e4] hint="in:Bob"', '  - generic [ref=e5] hint="in:Bob"', '- button "Edit" [ref=e6] hint="in:Ann"',
    ].join("\n")).split("\n")).toEqual([
      '- row "Select row 1 Jon Snow" [ref=e1]', "  - gridcell [ref=e2] clickable", '    - checkbox "Pick" [ref=e3] hint="name:pick"',
      '- button "Edit" [ref=e4] hint="in:Bob"', "  - generic [ref=e5]", '- button "Edit" [ref=e6] hint="in:Ann"',
    ]);
  });
});

describe("the words of a command line", () => {
  it("a selector keeps its own quotes without quotes around it; other quotes are the command line's", () => {
    expect(parseCommand("frame iframe[title='Sandpack Preview']").argv).toEqual(["frame", "iframe[title='Sandpack Preview']"]);
    expect(parseCommand('click input[name="a b" i] ').argv).toEqual(["click", 'input[name="a b" i]']);
    expect(parseCommand('click button:has-text("Sign in")').argv).toEqual(["click", 'button:has-text("Sign in")']);
    expect(parseCommand("click \"a[href='/x y']\"").argv).toEqual(["click", "a[href='/x y']"]);
    expect(parseCommand("fill #q 'a b'").argv).toEqual(["fill", "#q", "a b"]);
    expect(parseCommand('fill #q x="1 2"').argv).toEqual(["fill", "#q", "x=1 2"]);
  });

  it("where no element can be chosen first (a frame), the exact name is tried before the line as given", () => {
    expect(exactFirst(["find", "role", "button", "click", "--name", "Save"])).toEqual([["find", "role", "button", "click", "--name", "Save", "--exact"], ["find", "role", "button", "click", "--name", "Save"]]);
    expect(exactFirst(["find", "nth", "1", "a"])).toEqual([["find", "nth", "1", "a"]]);
  });
});

describe("asMeant", () => {
  const line = (s: string): string[] => asMeant(s.split("|"));
  it("words without quotes are one text; words after a role are its name", () => {
    expect(line("find|text|관람|안내|click")).toEqual(["find", "text", "관람 안내", "click"]);
    expect(line("find|label|First|name|fill|Kim|Lee")).toEqual(["find", "label", "First name", "fill", "Kim", "Lee"]);
    expect(line("find|role|link|View|history|click")).toEqual(["find", "role", "link", "click", "--name", "View history"]);
  });
  it("a line that is right already is left alone", () => {
    for (const s of ["find|text|Fees|click", "find|role|button|click|--name|Save as", "find|text|a b|fill|click", "find|first|.x|click", "find|role|link|--name|a|click", "click|@e3"]) expect(line(s), s).toEqual(s.split("|"));
  });
});
