import { describe, expect, it } from "vitest";
import { withoutRepeats } from "../../../src/mcp/tools/browser/browser.js";
import { parseCommand } from "../../../src/web/control/engines/ab-command.js";
import { chooseName, exactFirst, parseFind } from "../../../src/web/control/find-target.js";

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
