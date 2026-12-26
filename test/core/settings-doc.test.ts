// docs/settings.md lists every setting with its default and who may change it: six of them stood in no guide at all.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { USER_ONLY } from "../../src/mcp/tools/config.js";

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length > 0;
const leaves = (o: Record<string, unknown>, at = ""): Array<[string, unknown]> =>
  Object.entries(o).flatMap(([k, v]) => (isTable(v) && `${at}${k}` !== "calls.budget" ? leaves(v, `${at}${k}.`) : [[`${at}${k}`, v] as [string, unknown]]));

const rows = new Map<string, { shown: string; who: string }>();
for (const line of readFileSync(new URL("../../docs/settings.md", import.meta.url), "utf8").split(/\r?\n/)) {
  const cells = line.split(/(?<!\\)\|/).map((c) => c.trim());
  if (cells.length !== 6 || !cells[1]!.startsWith("`")) continue;
  let last = "";
  for (const m of cells[1]!.matchAll(/`([^`]+)`/g)) {
    last = m[1]!.startsWith(".") ? last.replace(/\.[^.]+$/, m[1]!) : m[1]!;
    rows.set(last, { shown: cells[2]!, who: cells[4]! });
  }
}

it("docs/settings.md has every setting, and none that is not there", () => {
  const all = [...leaves(DEFAULT_CONFIG as unknown as Record<string, unknown>).map(([k]) => k), "policy.key_expiry_warn_days"];
  expect([...rows.keys()].sort()).toEqual(all.sort());
});

it("gives the defaults that hold", () => {
  const plain = leaves(DEFAULT_CONFIG as unknown as Record<string, unknown>).filter(([k, v]) => k !== "timezone" && v !== "" && typeof v !== "object");
  expect(plain.map(([k]) => `${k} ${rows.get(k)?.shown.replace(/`/g, "")}`)).toEqual(plain.map(([k, v]) => `${k} ${String(v)}`));
});

it("says who may change each one", () => {
  expect([...rows].filter(([, r]) => r.who === "you").map(([k]) => k).sort()).toEqual(USER_ONLY.map((k) => k.join(".")).sort());
  expect([...rows].filter(([, r]) => r.who.startsWith("file")).map(([k]) => k.split(".")[0]).filter((k) => !["server", "audit", "hub"].includes(k!))).toEqual([]);
  expect([...rows].filter(([k, r]) => /^(?:server|audit|hub)\./.test(k) && !r.who.startsWith("file"))).toEqual([]);
});
