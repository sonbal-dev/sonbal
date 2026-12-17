// help: the help topics (web, connector format, failures, secrets, writes, approvals, accounts, hub); without a topic, the list.
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { HELP_TOPICS } from "../help.js";
import { procedureTopics } from "../procedures.js";
import { fail } from "./common.js";

/** The first heading line of a topic, without the "#". */
const titleOf = (body: string): string => (body.split("\n").find((l) => l.trim() !== "") ?? "").replace(/^#+\s*/, "").trim();

export function helpTool(core: Core): ToolSpec {
  return {
    name: "help",
    description: "Explain how to use this server. Without a topic it lists the topics; give a topic for its text. "
      + 'With topic "browser" and site (a host name) it gives that site\'s browser tips instead.',
    input: {
      topic: { type: "string", description: "A topic name from the list." },
      site: { type: "string", description: 'With topic "browser": a host name, e.g. docs.google.com; answers that host\'s browser tips (site rules\' browser.recipes, built-in and the user\'s).' },
    },
    readOnly: true,
    auditArgs: ["topic", "site"],
    async handler(a) {
      const all: Record<string, string> = { ...HELP_TOPICS, ...procedureTopics() };
      const topics = Object.keys(all);
      if (typeof a.topic !== "string") {
        // One entry for the procedures (help("procedure") lists them), not one per procedure.
        const listed = topics.filter((t) => !t.startsWith("procedure-"));
        return { ok: true, data: listed.map((topic) => ({ topic, title: titleOf(all[topic]!) })), next_steps: [`help("<topic>") returns one.`] };
      }
      const body = Object.hasOwn(all, a.topic) ? all[a.topic] : undefined;
      if (body === undefined) return fail(`No help topic "${a.topic}". Topics: ${topics.join(", ")}.`, "bad_request");
      if (typeof a.site === "string") {
        if (a.topic !== "browser") return fail('site goes with topic "browser".', "bad_request");
        const host = a.site.trim().toLowerCase();
        const tips = core.webRules.recipesFor(host);
        if (tips.length === 0) return { ok: true, data: `no tips for ${host}` };
        return { ok: true, data: tips };
      }
      return { ok: true, data: body };
    },
  };
}
