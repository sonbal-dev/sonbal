import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const TEXT = "Vietnam is a country.\n\n\n== Get in ==\nMind the rules.\n\n=== Visa policy ===\nKoreans: 45 days.\n\n=== By plane ===\nHanoi.\n\n\n== Get around ==\nTrains.";
const guide = async (args: Record<string, unknown>, page: Record<string, unknown> = { title: "Vietnam", extract: TEXT }) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { query: { pages: [page] } } }) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return await core.registry.get("wikivoyage")!.module.tools!.guide!.handler(args, core.pipeline.context("wikivoyage", undefined, GET)) as any;
};

describe("wikivoyage_guide", () => {
  it("gives the whole guide, or one section with what is under it", async () => {
    expect(await guide({ title: "Vietnam" })).toMatchObject({ ok: true, data: [{ title: "Vietnam", extract: TEXT }], sections: ["Get in", "Get around"] });
    expect((await guide({ title: "Vietnam", section: "get in" })).data).toEqual([{ title: "Vietnam", section: "Get in", text: TEXT.slice(TEXT.indexOf("== Get in"), TEXT.indexOf("== Get around")).trim() }]);
    expect((await guide({ title: "Vietnam", section: "Visa" })).data[0]).toMatchObject({ section: "Visa policy", text: "=== Visa policy ===\nKoreans: 45 days." });
  });

  it("names the sections when the one asked for is not there, and says that a title is wrong", async () => {
    expect(await guide({ title: "Vietnam", section: "Skiing" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("Get in, Visa policy, By plane, Get around") });
    expect(await guide({ title: "베트남" }, { title: "베트남", missing: true })).toMatchObject({ ok: true, data: [], note: expect.stringContaining("wikivoyage_search") });
  });
});
