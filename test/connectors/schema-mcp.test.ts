import { describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";

const STDIO = `sonbal: 1
id: fx
kind: mcp
title: Fixture
transport: stdio
command: node
args: [server.mjs, "--token={{secret.token}}"]
env:
  API_TOKEN: "{{secret.token}}"
credentials:
  token: { label: Token }
list: [echo]
exclude: [danger]
effects:
  - match: { tool: "order_*" }
    effect: trade
timeout_s: 120
idle_minutes: 5
remote: false
`;

const msgs = (text: string): string => parseConnector(text, "fx").errors.map((e) => e.message).join("\n");

describe("kind: mcp definitions", () => {
  it("parses a stdio definition", () => {
    const { def, errors } = parseConnector(STDIO, "fx");
    expect(errors).toEqual([]);
    expect(def).toMatchObject({ kind: "mcp", transport: "stdio", command: "node", list: ["echo"], exclude: ["danger"], timeout_s: 120, idle_minutes: 5, remote: false });
    expect(def!.env).toEqual({ API_TOKEN: "{{secret.token}}" });
    expect(def!.effects![0]).toMatchObject({ match: { tool: "order_*" }, effect: "trade" });
  });
  it("parses an http definition", () => {
    const { def, errors } = parseConnector("sonbal: 1\nid: fx\nkind: mcp\ntitle: F\ntransport: http\nurl: https://mcp.example.test/mcp\nheaders:\n  Authorization: \"Bearer {{secret.token}}\"\ncredentials:\n  token: { label: Token }\n", "fx");
    expect(errors).toEqual([]);
    expect(def).toMatchObject({ transport: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer {{secret.token}}" } });
  });
  it("names what a definition is missing or has wrong", () => {
    const base = "sonbal: 1\nid: fx\nkind: mcp\ntitle: F\n";
    expect(msgs(base + "transport: stdio\n")).toMatch(/a stdio mcp connector needs command/);
    expect(msgs(base + "transport: http\n")).toMatch(/an http mcp connector needs url/);
    expect(msgs(base + "transport: http\nurl: ftp://x.test/\n")).toMatch(/url/);
    expect(msgs(base + "transport: stdio\ncommand: x\ntimeout_s: 0\n")).toMatch(/timeout_s/);
    expect(msgs(base + "transport: stdio\ncommand: x\ntimeout_s: 201\n")).toMatch(/timeout_s/);
    expect(msgs(base + "transport: stdio\ncommand: x\nidle_minutes: -1\n")).toMatch(/idle_minutes/);
    expect(msgs(base + "transport: stdio\ncommand: x\nhosts: { default: \"https://a.test\" }\n")).toMatch(/hosts does not apply to kind: mcp/);
    expect(msgs(base + "transport: stdio\ncommand: x\ntools:\n  - { name: t, description: d, request: { path: /x } }\n")).toMatch(/tools does not apply to kind: mcp/);
    expect(msgs(base + "transport: stdio\ncommand: x\nexpose: { a: 1 }\n")).toMatch(/expose was replaced by list and exclude/);
    expect(msgs(base + "command: x\n")).toMatch(/transport/);
  });
  it("mcp-only fields are refused on other kinds", () => {
    const http = "sonbal: 1\nid: fx\nkind: http\ntitle: F\nhosts: { default: \"https://a.test\" }\n";
    expect(msgs(http + "timeout_s: 180\n")).toBe("");
    expect(msgs(http + "timeout_s: 201\n")).toMatch(/timeout_s is a whole number of seconds from 1 to 200 \(default 20\)/);
    expect(msgs("sonbal: 1\nid: fx\nkind: http\ntitle: F\nhosts: { default: \"https://a.test\" }\ncommand: x\n")).toMatch(/command applies only to kind: mcp/);
  });
});
