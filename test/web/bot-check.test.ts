// The bot-check wording: what counts anywhere in the first 2500 characters, what only in a title or a short page.
import { describe, expect, it } from "vitest";
import { isBotCheckText, isNetworkBlockText, isStaticDenyText, NETWORK_BLOCK_PATTERNS } from "../../src/web/bot-check.js";

describe("isBotCheckText wording (W6 2.5)", () => {
  it.each([
    ["Vercel Security Checkpoint", "Vercel Security Checkpoint"],
    ["We're verifying your browser", "We're verifying your browser"],
    ["We’re verifying your browser (curly apostrophe)", "We’re verifying your browser"],
  ])("%s is specific: it counts in a long text too", (_n, phrase) => {
    expect(isBotCheckText(`${phrase} ${"filler words ".repeat(200)}`)).toBe(true);
  });

  it("Please enable cookies counts in a title or a short page, not in a long text", () => {
    expect(isBotCheckText("Please enable cookies and reload.")).toBe(true);
    expect(isBotCheckText("some body", "Please enable cookies")).toBe(true);
    expect(isBotCheckText(`${"filler words ".repeat(200)} Please enable cookies`)).toBe(false);
  });
});

describe("isStaticDenyText: a refusal that never resolves (W6 task 18)", () => {
  const DENY = `Access Denied You don't have permission to access "http://shop.example.test/item" on this server. Reference #18.2f4e1b02.1700000000.1a2b3c4d`;

  it("an edge server's static refusal is a block page, and a static one", () => {
    expect(isBotCheckText(DENY, "Access Denied", "https://shop.example.test/item")).toBe(true);
    expect(isStaticDenyText(DENY, "Access Denied")).toBe(true);
    expect(isStaticDenyText(DENY.replace("'", "’"))).toBe(true);
  });

  it("real challenges still wait: they are not static refusals", () => {
    for (const t of ["Just a moment... Checking your browser before accessing the site.", "Performing security verification", "Attention Required! Please verify you are human",
      "Powered and protected by", "Access Denied Please enable cookies and reload", `${DENY} Checking your browser`]) {
      expect(isStaticDenyText(t), t).toBe(false);
    }
    expect(isStaticDenyText(DENY, "Just a moment...")).toBe(false);
  });

  it("a long page that happens to quote the phrase is neither", () => {
    expect(isStaticDenyText(`${DENY} ${"filler words ".repeat(200)}`)).toBe(false);
    expect(isStaticDenyText(DENY, undefined, 5_000)).toBe(false);
  });

  it("the bot-check fixtures still are bot checks", () => {
    expect(isBotCheckText("Just a moment... Checking your browser")).toBe(true);
    expect(isBotCheckText("Powered and protected by")).toBe(true);
    expect(isBotCheckText("Access Denied Please enable cookies")).toBe(true);
  });
});

describe("isNetworkBlockText: the explicit wording of an IP or network block (ruling R2)", () => {
  it.each([
    ['{"message":"This IP address is blocked due to suspected web scraping activity and has been reported."}'],
    ["Your IP has been temporarily blocked."],
    ["YOUR IP ADDRESS WAS BANNED"],
    ["This IP is denied."],
    ["Access to this site was blocked due to automated traffic."],
    ["Requests blocked due to suspected scraping."],
    ["We noticed suspected scraping from your network."],
    ["Too many requests from this IP, please try again later."],
    ["too many requests from your ip"],
  ])("%s is a block", (text) => {
    expect(isNetworkBlockText(text)).toBe(true);
  });

  it.each([
    ["an article about scraping", "Web scraping is a technique for extracting data from websites; many sites block scrapers that ignore robots.txt."],
    ["an article about IP addresses", "Your IP address is assigned by your provider and may change when the router restarts."],
    ["a rate limit without a block", "Too many requests. Please slow down."],
    ["a generic access denial", "Access Denied. You don't have permission to access this page."],
  ])("%s is not a block", (_n, text) => {
    expect(isNetworkBlockText(text)).toBe(false);
  });

  it("keeps its patterns in a named constant", () => {
    expect(NETWORK_BLOCK_PATTERNS.length).toBeGreaterThanOrEqual(4);
  });
});
