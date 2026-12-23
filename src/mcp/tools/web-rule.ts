// web_rule_add / web_rule_remove: site rules for the web reader (design 6.2). A rule takes effect at once.
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { WebRuleError } from "../../web/rules.js";
import { fail } from "./common.js";

const HELP = "A rule has: id, match { hosts, paths (path templates: literal segments, {name} = one captured segment, * = one segment, ** = the rest, last only; e.g. /{blogId}/{logNo}) }, rewrite (\"https://m.example.com/{name}\", filled from {name} captures or query parameters of the same name), "
  + "extract { main, title, image_attr, drop, last, links [{ onclick, href }] }, render (never|auto|always), wait { until, extra_ms }, min_text, login, format, browser { recipes, login, dialogs, quiet } (for the browser tools: tips for the AI, sign-in hints, dialog policies; the web reader ignores it).";

export function webRuleAddTool(core: Core): ToolSpec {
  return {
    name: "web_rule_add",
    description: `Add or replace a site rule for reading web pages (read_url). It is active immediately and replaces a built-in rule with the same id. ${HELP}`,
    input: {
      id: { type: "string", required: true, description: "Rule id: lowercase letters, digits and underscores. Must match the id in the definition." },
      definition: { type: ["string", "object"], required: true, description: "The rule as YAML text or as an object." },
    },
    readOnly: false,
    auditArgs: ["id"],
    async handler(a) {
      const id = String(a.id);
      try {
        const r = core.webRules.add(id, a.definition as string | Record<string, unknown>);
        return {
          ok: true,
          data: { id, replaced_builtin: r.builtinReplaced },
          ...(r.builtinReplaced ? { note: `This replaces the built-in rule "${id}"; web_rule_remove brings it back.` } : {}),
        };
      } catch (e) {
        if (!(e instanceof WebRuleError)) throw e;
        return fail(`Rule ${id} was not added: ${e.message}`, "bad_request", {
          errors: e.errors, next_steps: ["Fix the rule and call web_rule_add again."],
        });
      }
    },
  };
}

export function webRuleRemoveTool(core: Core): ToolSpec {
  return {
    name: "web_rule_remove",
    description: "Remove a user site rule. A built-in rule with the same id becomes active again.",
    input: { id: { type: "string", required: true, description: "Rule id." } },
    readOnly: false,
    auditArgs: ["id"],
    async handler(a) {
      const id = String(a.id);
      if (!core.webRules.remove(id)) {
        return fail(core.webRules.isBuiltin(id)
          ? `${id} is a built-in rule and cannot be removed (add a user rule with the same id to change it).`
          : `No user site rule named "${id}".`, "bad_request");
      }
      return { ok: true, data: { id, removed: true, builtin_active: core.webRules.isBuiltin(id) } };
    },
  };
}
