// help: the help topics (web, connector format, failures, secrets, writes, approvals, accounts, hub); without a topic, the list.
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { HELP_TOPICS, HELP_WHEN } from "../help.js";
import { procedureTopics } from "../procedures.js";
import { fail } from "./common.js";

/** The first heading line of a topic, without the "#". */
const titleOf = (body: string): string => (body.split("\n").find((l) => l.trim() !== "") ?? "").replace(/^#+\s*/, "").trim();

/** Words people use for a topic that is called otherwise, Korean ones by how they begin. */
const SAID: Readonly<Record<string, string>> = {
  설치: "install", 업데이트: "install", 폰: "phone", 휴대폰: "phone", 허브: "hub", 키: "secrets", key: "secrets", 비밀번호: "secrets", 안전: "safe", 필터: "ads", 광고: "ads", 브라우저: "website", 로그인: "sign", 주문: "orders", 승인: "approves",
  추가: "adding", 실시간: "live", 계좌: "accounts", 실패: "failed", 오류: "failed", 파일: "files", 웹: "page", 페이지: "page",
};
const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 || /\p{Script=Hangul}/u.test(w));

/** The one topic whose name and "when" hold the most of the words asked, or undefined when none or several do. */
export function closest(asked: string, all: Readonly<Record<string, string>>): string | undefined {
  const want = new Set(words(asked).flatMap((w) => [w, ...Object.entries(SAID).filter(([k]) => w.startsWith(k)).map(([, v]) => v)]));
  const scored = Object.keys(all).filter((t) => HELP_WHEN[t] !== undefined).map((t) => {
    const has = new Set(words(`${t} ${HELP_WHEN[t]!}`));
    return [t, [...want].filter((w) => has.has(w)).length + (want.has(t) ? 2 : 0)] as const;
  }).sort((x, y) => y[1] - x[1]);
  return scored.length > 0 && scored[0]![1] > 0 && scored[0]![1] > (scored[1]?.[1] ?? 0) ? scored[0]![0] : undefined;
}

export function helpTool(core: Core): ToolSpec {
  return {
    name: "help",
    description: "Explain how to use this server. Without a topic it lists the topics; give a topic for its text. "
      + 'With topic "browser" and site (a host name) it gives that site\'s browser tips instead.',
    input: {
      topic: { type: "string", description: "A topic name from the list, or words for what you want to know, e.g. phone, keys, new API." },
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
        return { ok: true, data: listed.map((topic) => ({ topic, when: HELP_WHEN[topic] ?? titleOf(all[topic]!) })), next_steps: [`help("<topic>") returns one.`] };
      }
      // A question in place of a name ("use on my phone") gets the topic that answers it, when one clearly does.
      const near = Object.hasOwn(all, a.topic) ? a.topic : closest(a.topic, all);
      const body = near === undefined ? undefined : all[near];
      if (body === undefined) return fail(`No help topic "${a.topic}". Topics: ${topics.join(", ")}.`, "bad_request", { next_steps: [`help() lists the topics with what each is about; help("secrets") is about keys, help("web") about pages, help("browser") about the browser.`] });
      if (typeof a.site === "string") {
        if (a.topic !== "browser") return fail('site goes with topic "browser".', "bad_request");
        const host = a.site.trim().toLowerCase();
        const tips = core.webRules.recipesFor(host);
        if (tips.length === 0) return { ok: true, data: `no tips for ${host}` };
        return { ok: true, data: tips };
      }
      return { ok: true, data: body, ...(near !== a.topic ? { note: `there is no topic "${a.topic}"; this is "${near}" (${HELP_WHEN[near!] ?? titleOf(body)}). help() lists them all` } : {}) };
    },
  };
}
