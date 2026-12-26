// A failed Playwright action's message: its call log repeats every retry, which an agent pays for and learns nothing from.
import { describe, expect, it } from "vitest";
import { codeLine, shortLog, syntaxLine, whatToDo } from "../../../src/web/control/engines/run-host.js";

const RETRY = `    - waiting for element to be visible, enabled and stable
    - element is visible, enabled and stable
    - scrolling into view if needed
    - done scrolling
    - <div class="backdrop"></div> from <div class="overlay">…</div> subtree intercepts pointer events
  - retrying click action
    - waiting 500ms
`;
const MESSAGE = `frame.click: Timeout 15000ms exceeded.
Call log:
  - waiting for locator('button').first()
    - locator resolved to <button class="go">…</button>
  - attempting click action
${RETRY.repeat(20)}`;

describe("shortLog", () => {
  it("keeps each line of the call log once, and says what covered the element", () => {
    const short = shortLog(MESSAGE);
    expect(short.split("\n").length).toBeLessThanOrEqual(14);
    expect(short).toContain("frame.click: Timeout 15000ms exceeded.");
    expect(short.match(/intercepts pointer events/g)).toHaveLength(1);
    expect(whatToDo("TypeError: Failed to parse URL from /board")).toMatch(/runs in Node.*page\.evaluate/);
    expect(whatToDo(MESSAGE)).toMatch(/lies over the element: <div class="backdrop"><\/div>\. Close it first/);
  });
  it("says what to do when several elements match, when none came, and for require", () => {
    const hidden = (n: string): string => `TimeoutError: frame.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('#q')\n    - locator resolved to ${n}<input id="q"/>\n  - attempting fill action\n      - element is not visible`;
    expect(whatToDo(hidden(""))).toMatch(/^locator\('#q'\) is on the page but hidden\. Click the button that opens it/);
    expect(whatToDo(hidden("2 elements. Proceeding with the first one: "))).toMatch(/only the first of 2 matches: take the shown one with \.locator\("visible=true"\)/);
    expect(whatToDo("locator.waitFor: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('#q').first() to be visible\n    2 × locator resolved to hidden <input id=\"q\"/>")).toMatch(/^locator\('#q'\)\.first\(\) is on the page but hidden\./);
    expect(whatToDo("frame.innerText: Error: strict mode violation: locator('p') resolved to 6 elements:\n  1) <p>")).toMatch(/^locator\('p'\) matches 6 elements .*\.first\(\)/);
    expect(whatToDo("frame.innerText: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('h1')")).toMatch(/^Nothing on the page matched locator\('h1'\)/);
    expect(whatToDo("frame.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('b')\n    - locator resolved to <b>x</b>\n  - element is not visible")).toMatch(/^locator\('b'\) is on the page but hidden/);
    expect(whatToDo("frame.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('b')\n    - locator resolved to <b>x</b>\n  - element is not stable")).toBeUndefined();
    expect(whatToDo("require is not defined")).toMatch(/await import\(/);
    expect(whatToDo("Error: frame.evaluate: ReferenceError: chk is not defined\n    at eval")).toMatch(/page\.evaluate\(\(chk\) => \.\.\., chk\)/);
    expect(whatToDo("Error: Too many arguments. If you need to pass more than 1 argument to the function wrap them in an object.")).toMatch(/one object/);
    expect(syntaxLine("const a = 1;\nconst b = a +* 2;\nreturn b")).toBe("line 2: const b = a +* 2;");
    expect(syntaxLine("let a = 1;\nlet a = 2;")).toBe("line 2: let a = 2;");
    expect(syntaxLine("const t = 1;\nreturn page.title(")).toMatch(/^after line 2: a bracket/);
    expect(syntaxLine("return await page.title()")).toBeUndefined();
    expect(whatToDo("SyntaxError: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON")).toMatch(/HTML page, not JSON/);
  });
  it("names the line of the code an error came from", () => {
    const code = "const a = 1;\nawait page.click('#go');\nreturn a;";
    expect(codeLine("Error: x\n    at eval (eval at run (file:///child.mjs:7:1), <anonymous>:5:12)\n    at run", code)).toBe("line 2: await page.click('#go');");
    expect(codeLine("Error: x\n    at run (file:///child.mjs:7:1)", code)).toBeUndefined();
  });
  it("a short log and a message without one stay as they are", () => {
    const one = "frame.click: Timeout 500ms exceeded.\nCall log:\n  - waiting for locator('#nope')";
    expect(shortLog(one)).toBe(one);
    expect(shortLog("TypeError: x is null")).toBe("TypeError: x is null");
    expect(whatToDo("TypeError: x is null")).toBeUndefined();
  });
});
