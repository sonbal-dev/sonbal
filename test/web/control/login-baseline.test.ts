// The pre-submit baseline (login.ts BASE_ATTR): a refusal the page showed before the submit is not the site's answer,
// but the same element showing a different text after the submit is.
import { describe, expect, it } from "vitest";
import { BASE_ATTR, refusalTexts, textMark } from "../../../src/web/control/login.js";
import { parsePage } from "../../../src/web/detect.js";

const page = (alert: string, mark: string) => parsePage(
  `<html ${BASE_ATTR}="1"><body><form><input type="password"></form><div role="alert" ${BASE_ATTR}="1" ${BASE_ATTR}-t="${mark}">${alert}</div></body></html>`);

describe("login baseline", () => {
  it("an unchanged refusal from before the submit is old", () => {
    expect(refusalTexts(page("Wrong password", textMark("Wrong password")), { seq: 1, captcha: false })).toEqual([]);
  });

  it("the same element with a new refusal text is the site's answer", () => {
    expect(refusalTexts(page("Too many failed attempts", textMark("Wrong password")), { seq: 1, captcha: false })).toEqual(["Too many failed attempts"]);
  });
});
