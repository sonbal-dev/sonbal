// The admin page's Filter tab (design 2026-12-22-context-filter): the user's rules in their own words, what the filter
// took out lately, and how the models did this month. The switches (the whole filter, one rule) act at once; the rest is
// written with Save. The same rules can be set in a chat (the config tool) unless filters.edit is
// owner; this page always may, it is the owner's.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_CONFIG, editConfigText, type FilterCover, type FilterRule } from "../core/config.js";
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import { UNLOCK_PATH } from "../filter/lock.js";
import type { MonthStats } from "../filter/stats.js";
import { esc, layout, nav, type Lang } from "./pages.js";

export class FilterError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export interface FilterView {
  enabled: boolean; stats: MonthStats;
  /** The rules hold on the user's phone too. */
  phone: boolean;
  /** How far the filter goes beside a page's words. */
  cover: FilterCover;
  /** The whole filter's list of apps, and the apps there are to choose from. */
  apps: string[]; known: KnownApp[];
  rules: FilterRule[]; models: Array<{ id: string; free_only?: boolean }>; edit: "chat" | "owner"; on_error: "show" | "hide"; monthly_usd: number; spent_usd: number;
  /** The user's padlock: rules and recent are empty then, count says how many rules there are and how many are on. */
  locked: boolean; count: { all: number; on: number };
  /** The hub decides for an attached PC: its page is the one to use. */
  attached: boolean;
  key: boolean;
  recent: Array<{ at: number; url: string; removed: Array<{ rule: string; text: string; p?: number }> }>;
}

/** An app the page can name: an attached PC, one connected to the hub, or one that was here since the daemon started. */
export interface KnownApp { name: string; pc?: true }

export function filterView(core: Core, connected: readonly KnownApp[] = []): FilterView {
  const f = core.config.get().filters;
  // The names in the settings stay on the page also while that app is away.
  const named = [...f.apps, ...(f.locked ? [] : f.rules.flatMap((r) => r.apps ?? []))].map((a) => a.replace(/^!/, "").trim()).filter((a) => a !== "*" && a !== "");
  const known = new Map<string, KnownApp>();
  for (const a of [...connected, ...[...core.filter.seen, ...named].map((name): KnownApp => ({ name }))]) if (!known.has(a.name.toLowerCase())) known.set(a.name.toLowerCase(), a);
  let key = false;
  try { key = core.vault.has("openrouter", "default"); } catch { /* a locked vault: shown as no key */ }
  return {
    enabled: f.enabled, phone: f.phone, cover: f.cover, apps: f.apps, known: [...known.values()], stats: core.filter.judge.stats.month(), rules: f.locked ? [] : f.rules,
    locked: f.locked, count: { all: f.rules.length, on: f.rules.filter((r) => r.enabled !== false).length }, models: f.models, edit: f.edit, on_error: f.on_error, monthly_usd: f.monthly_usd,
    spent_usd: core.filter.judge.spentUsd(), attached: core.filter.remote !== undefined, key, recent: f.locked ? [] : core.filter.recent.slice(-20).reverse(),
  };
}

/**
 * POST /api/filter {enabled?, phone?, cover?, apps?, rules?, models?, on_error?, monthly_usd?} or {switch: {name, enabled}} for one rule: writes
 * them into config.yaml; a bad value changes nothing. {locked: true} closes the padlock; only `unlock` (its own address,
 * UNLOCK_PATH, which browser control refuses) opens it.
 */
export function unlockFilter(core: Core): string { return saveFilter(core, { locked: false }, true); }

export function saveFilter(core: Core, body: unknown, unlock = false): string {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (core.filter.remote !== undefined) throw new FilterError(409, "This PC follows its hub's rules: change them on the hub's page. Nothing was changed.");
  if (b.locked !== undefined && b.locked !== !unlock) throw new FilterError(400, "The lock is opened with its own button on the Filter page. Nothing was changed.");
  if (core.config.get().filters.locked && (b.rules !== undefined || b.switch !== undefined)) throw new FilterError(409, "The rules are locked: open the lock first. Nothing was changed.");
  const one = b.switch as { name?: unknown; enabled?: unknown } | undefined;
  if (one !== undefined) {
    const rules = core.config.get().filters.rules;
    if (typeof one !== "object" || one === null || typeof one.enabled !== "boolean" || !rules.some((r) => r.name === one.name)) throw new FilterError(404, "There is no such rule (any more): reload the page. Nothing was changed.");
    b.rules = rules.map((r) => { if (r.name !== one.name) return r; const { enabled: _, ...rest } = r; return one.enabled === true ? rest : { ...rest, enabled: false }; });
  }
  // Only what is sent changes.
  if (typeof b.cover === "object" && b.cover !== null) b.cover = { ...core.config.get().filters.cover, ...b.cover };
  const keys = (["enabled", "phone", "cover", "apps", "rules", "models", "on_error", "monthly_usd", "locked"] as const).filter((k) => b[k] !== undefined);
  if (keys.length === 0) throw new FilterError(400, 'Send {"rules": [...]}, {"enabled": true} or another setting of the filter.');
  const file = core.paths.config;
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new FilterError(500, `Cannot read config.yaml: ${(e as Error).message}`); }
  for (const k of keys) {
    const r = editConfigText(text, ["filters", k], b[k]);
    if ("errors" in r) throw new FilterError(400, r.errors.map((e) => e.message).join("; "));
    text = r.text;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeDurable(file, text);
  core.config.reload();
  const f = core.config.get().filters;
  return `changed the context filter (${keys.join(", ")}): ${f.enabled ? "on" : "off"}, ${f.rules.filter((r) => r.enabled !== false).length} of ${f.rules.length} rules on`;
}

const EXAMPLES: Record<Lang, FilterRule[]> = {
  ko: [
    { name: "정치", text: "정당, 선거, 정치인, 국회·정부의 정치 활동에 관한 말이다. 회사 내 정치, 기관 이용 안내, 역사 속 인물의 출생 같은 사실, 임금 협상은 해당하지 않는다.", do: "remove" },
    { name: "광고", text: "읽는 사람에게 상품·서비스의 구매, 가입, 상담을 권하거나, 협찬·제휴 수수료를 알리는 홍보 문구다. 사용 후기나 광고를 화제로 다루는 이야기는 해당하지 않는다.", do: "remove" },
    { name: "스포일러", text: "영화, 드라마, 소설의 결말이나 반전 내용을 실제로 알려 주는 말이다. 반전이 있다고만 하거나 방영 시간을 말하는 것은 해당하지 않는다.", do: "remove" },
    { name: "결제와 해지", action: "이 버튼을 누르면 돈이 나가거나(결제, 주문, 송금, 후원, 유료 가입, 자동 결제가 걸린 체험), 구독·계정·자료가 해지·삭제된다.", do: "ask" },
  ],
  en: [
    { name: "politics", text: "About parties, elections, politicians, or the political activity of a parliament or government. Office politics, opening hours of public offices and facts about historical figures are not.", do: "remove" },
    { name: "ads", text: "Urges the reader to buy, sign up or ask for a consultation, or discloses a sponsorship or affiliate fee. A review, or a story about advertising, is not.", do: "remove" },
    { name: "spoilers", text: "Actually tells the ending or a twist of a film, series or novel. Saying that there is a twist, or when it airs, is not.", do: "remove" },
    { name: "payments", action: "Pressing the button spends money (a payment, order, transfer, donation, paid plan, or a trial that renews by itself) or cancels or deletes a subscription, an account or data.", do: "ask" },
  ],
};

const T = {
  en: {
    title: "Filter",
    intro: "Say in your own words what the AI should not be given, or what it must not press. It applies from the next page on. You can also just tell the AI in a chat, such as \"leave politics out from now on\".",
    attached: "This PC follows the rules of its hub. Change them on the hub's admin page.",
    noKey: "No OpenRouter key is stored, so nothing can be judged yet. Add it on the Keys page (connector openrouter).",
    rules: "Rules", kind: "What it is about", text: "Text to take out", action: "Buttons not to press", name: "Name of the rule", meaning: "What it means", meaningHint: "Also saying what does not count makes it more exact.", then: "Then",
    remove: "Remove it", mark: "Keep it, with a note", ask: "Ask me first", deny: "Never press", allow: "Allow (an exception)",
    sites: "Sites", sitesHint: "Separate with commas; !example.com leaves one out.", allSites: "every site", scope: "Where it holds", drop: "Delete", add: "Add a rule", example: "Add an example", save: "Save", none: "No rule yet: nothing is filtered.",
    hide: "When no model answers", hideNo: "Give the text unfiltered and say so", hideYes: "Give the AI no text",
    limit: "Monthly limit for paid models", cost: "${c} used this month", models: "Models",
    recent: "Taken out lately", recentHint: "Only you see this. Older ones are in the audit log.", nothing: "Nothing since this daemon started.", with: "with the sentence before",
    privacy: "The text of the pages these rules apply to goes to OpenRouter and the model's provider, signed-in pages too. Leave private sites out with \"!\".",
    apps: "Apps it works for", others: "Apps connected later", all: "every app", noApp: "no app", except: "every app except {a}", only: "only {a}",
    far: "How far it goes", farHint: "The words of pages are always filtered. Choose what else is covered.", edit: "Edit", fold: "Close", recentNav: "Taken out", statsNav: "Use", order: "Order of the models",
    shots: "Cover them in screenshots", shotsHint: "The words are painted over in pictures of a page.",
    search: "Do not find them in a search", searchHint: "Finding or counting a removed word answers that it is not there: in the browser, on the phone, in the call log.",
    links: "Hide link addresses too", linksHint: "An address that spells out a title, such as /news/election-results, is cut to its site. The AI cannot open that link then.",
    code: "Code the AI writes", codeHint: "Where a rule holds, may the AI run code it wrote on the page?", codeFilter: "Run it and filter the result", codeFilterHint: "The AI can do more. A yes/no question such as \"is this word here?\" cannot be filtered.", codeBlock: "Do not run it", codeBlockHint: "That way is closed too. The AI then has only the ready-made commands: reading, finding, pressing.",
    phone: "Use it on the phone too", phoneHint: "Screens, notifications, messages and presses of a connected Android phone. To leave an app out, add !com.example.app to a rule's sites.",
    master: "Use the filter", count: "{n} of {m} rules on", masterOff: "The filter is off: nothing is filtered. Your rules are kept.", use: "Use this rule", switched: "Applied", unsaved: "Not saved yet.", revert: "Undo",
    free: "free", per: "per million tokens", perCall: "per call", noModel: "(none)", standard: "recommended", pick: "Choose at least one model.",
    modelHint: "Tried in this order: the next model is asked only when the one before fails or does not answer. A free one is no longer used once it costs money. The recommended ones were measured on Korean text; others may take out too much or too little.",
    stats: "This month's use", model: "Model", calls: "Calls", failed2: "Failed", avg: "Average time", questions: "Questions", usd: "Cost", noStats: "No model was asked this month.",
    pages: "Pages judged", removed: "Pieces taken out", added: "Time added per page", sec: "{s} s",
    lock: "Lock", unlock: "Open the lock", lockedTitle: "The rules are locked", lockedText: "{m} rules, {n} on. The filter works as before; what the rules say and what they took out is hidden from this page and from the AI.", lockFirst: "Save or undo your changes before locking.",
    lockHint: "Hides the rules on this page and from the AI", byAi: "An AI is using this tab, so the lock stays closed. Open it in another tab yourself.",
    keysOnly: "This page was opened from a link an assistant was given, so it cannot change the rules.", empty: "Rule {n}: write what to take out or not to press.", badsite: "Rule {n}: the site \"{s}\" is not an address such as example.com.", working: "Working...", failed: "Not done", unreachable: "no answer", saved: "Saved",
  },
  ko: {
    title: "필터",
    intro: "AI에게 주고 싶지 않은 내용이나 누르지 않았으면 하는 버튼을 평소 말로 적으세요. 저장하면 다음 페이지부터 바로 적용됩니다. 대화창에서 AI에게 \"앞으로 정치 이야기는 빼고 읽어 줘\"라고 말해도 됩니다.",
    attached: "이 PC는 허브의 규칙을 따릅니다. 허브의 관리 화면에서 바꾸세요.",
    noKey: "OpenRouter 키가 없어 아직 판단할 수 없습니다. 키 화면에서 openrouter 커넥터에 넣으세요.",
    rules: "규칙", kind: "대상", text: "빼고 싶은 글", action: "누르지 말 버튼", name: "규칙 이름", meaning: "뜻", meaningHint: "해당하지 않는 것도 함께 적으면 더 정확합니다.", then: "처리",
    remove: "지우기", mark: "남기고 표시만", ask: "나에게 먼저 묻기", deny: "절대 누르지 않기", allow: "허용(예외)",
    sites: "사이트", sitesHint: "여러 개는 쉼표로 나눕니다. !example.com처럼 적으면 그 사이트만 뺍니다.", allSites: "모든 사이트", scope: "적용 범위", drop: "삭제", add: "규칙 추가", example: "예시로 추가", save: "저장", none: "규칙이 없습니다. 아무것도 거르지 않습니다.",
    hide: "모델이 모두 답하지 않을 때", hideNo: "거르지 않은 글을 주고 알리기", hideYes: "AI에게 글을 주지 않기",
    limit: "유료 모델 월 한도", cost: "이번 달 ${c} 사용", models: "모델",
    recent: "최근에 지운 문장", recentHint: "나에게만 보입니다. 더 오래된 것은 감사 기록에 있습니다.", nothing: "데몬이 시작된 뒤로 지운 것이 없습니다.", with: "앞 문장에 이어진 말",
    privacy: "규칙이 적용되는 페이지의 글은 OpenRouter와 모델 제공사로 나갑니다. 로그인한 페이지도 같습니다. 빼고 싶은 사이트는 \"!\"를 붙여 적으세요.",
    apps: "적용할 앱", others: "새로 연결하는 앱", all: "모든 앱", noApp: "적용하는 앱 없음", except: "{a} 빼고 모두", only: "{a}만",
    far: "어디까지 막을지", farHint: "페이지의 글은 항상 거릅니다. 그 밖에 무엇까지 막을지 고르세요.", edit: "편집", fold: "접기", recentNav: "지운 문장", statsNav: "사용 통계", order: "모델 순서",
    shots: "화면 캡처에서 가리기", shotsHint: "캡처한 그림에서 지울 글의 자리를 비웁니다.",
    search: "낱말로 찾아도 없다고 하기", searchHint: "지운 낱말을 찾거나 세면 없는 것으로 답합니다. 브라우저, 휴대폰, 사용 기록 검색에 적용됩니다.",
    links: "링크 주소도 가리기", linksHint: "/news/총선-결과처럼 제목이 드러나는 주소는 사이트 첫 주소만 남깁니다. AI가 그 링크를 바로 열 수 없게 됩니다.",
    code: "AI가 직접 짠 코드", codeHint: "규칙이 적용되는 페이지에서 AI가 직접 짠 코드를 실행해도 될까요?", codeFilter: "실행하고 결과를 거르기", codeFilterHint: "AI가 더 많은 일을 할 수 있습니다. \"이 낱말이 있나?\"처럼 예/아니요만 묻는 것은 거르지 못합니다.", codeBlock: "실행하지 않기", codeBlockHint: "그 길까지 막습니다. AI는 읽기, 찾기, 누르기 같은 정해진 명령만 쓸 수 있습니다.",
    phone: "휴대폰에도 적용", phoneHint: "연결한 안드로이드 휴대폰의 화면, 알림, 문자, 누르기입니다. 앱을 빼려면 규칙의 사이트 칸에 !com.example.app처럼 적으세요.",
    master: "필터 사용", count: "규칙 {m}개 중 {n}개 켜짐", masterOff: "필터가 꺼져 있어 아무것도 거르지 않습니다. 규칙은 그대로 남아 있습니다.", use: "이 규칙 사용", switched: "적용했습니다", unsaved: "아직 저장하지 않았습니다.", revert: "되돌리기",
    free: "무료", per: "/ 100만 토큰", perCall: "/ 호출", noModel: "(사용 안 함)", standard: "추천", pick: "모델을 하나 이상 고르세요.",
    modelHint: "번호 순서대로 씁니다. 앞 모델이 실패하거나 답하지 않을 때만 다음 모델에 묻습니다. 무료 모델은 유료로 바뀌면 자동으로 쓰지 않습니다. 추천 모델은 한국어 글로 정확도를 재 본 것이고, 다른 모델은 덜 지우거나 더 지울 수 있습니다.",
    stats: "이번 달 사용 통계", model: "모델", calls: "호출", failed2: "실패", avg: "평균 응답", questions: "질문 수", usd: "요금", noStats: "이번 달에 부른 모델이 없습니다.",
    pages: "판단한 페이지", removed: "지운 조각", added: "페이지당 추가 시간", sec: "{s}초",
    lock: "잠그기", unlock: "잠금 열기", lockedTitle: "규칙이 잠겨 있습니다", lockedText: "규칙 {m}개 중 {n}개가 켜져 있고, 필터는 그대로 작동합니다. 규칙 내용과 지운 문장은 이 화면과 AI에게 보이지 않습니다.", lockFirst: "바꾼 내용을 저장하거나 되돌린 뒤에 잠가 주세요.",
    lockHint: "이 화면과 AI에게 규칙 내용을 숨깁니다", byAi: "AI가 쓰고 있는 탭이라 잠금을 열지 않았습니다. 다른 탭에서 직접 열어 주세요.",
    keysOnly: "이 페이지는 어시스턴트에게 준 링크로 열려 규칙을 바꿀 수 없습니다.", empty: "{n}번째 규칙에 뺄 내용을 적어 주세요", badsite: "{n}번째 규칙의 사이트 \"{s}\"은(는) example.com 같은 주소가 아닙니다", working: "처리 중...", failed: "하지 못함", unreachable: "응답 없음", saved: "저장했습니다",
  },
} as const;

// Rows are clones of the page's template; values go in as properties, never as HTML.
const SCRIPT = `
{
  const F = document.getElementById("cf"), D = F.dataset, list = F.querySelector("#rules"), tpl = document.getElementById("rule");
  const st = F.querySelector(".st"), bar = F.querySelector(".bar"), acts = [...bar.querySelectorAll("button")], none = F.querySelector("#none");
  const data = JSON.parse(document.getElementById("cf-data").textContent);
  const master = F.querySelector("[name=master]");
  // One line per rule: what it is, what happens, where. The rest unfolds.
  const sum = (row) => {
    const one = (n) => row.querySelector("[name=" + n + "]").selectedOptions[0].textContent;
    row.querySelector(".kind").textContent = one("kind"); row.querySelector(".then").textContent = one("do");
  };
  const unfold = (row, open) => { const b = row.querySelector("[name=edit]"); row.querySelector(".more").hidden = !open; b.textContent = open ? D.fold : D.edit; b.setAttribute("aria-expanded", String(open)); };
  const show = (row) => {
    const act = row.querySelector("[name=kind]").value === "action";
    for (const o of row.querySelectorAll("[name=do] option")) o.hidden = o.disabled = (o.dataset.for === "action") !== act;
    const d = row.querySelector("[name=do]");
    if (d.selectedOptions[0].disabled) d.value = act ? "ask" : "remove";
    sum(row);
  };
  const count = () => {
    if (none) none.hidden = list.children.length > 0;
    const all = [...list.querySelectorAll("[name=on]")], n = data.locked || { on: all.filter((x) => x.checked).length, all: all.length };
    F.querySelector("#state").textContent = master.checked ? D.count.replace("{n}", n.on).replace("{m}", n.all) : D.off;
  };
  // The bar at the bottom: what is not saved yet, or for a moment what just happened.
  let changed = false, timer;
  const tell = (cls, text, passes) => {
    clearTimeout(timer);
    st.className = "st" + cls; st.textContent = text; bar.hidden = false;
    for (const b of acts) b.hidden = !changed;
    if (passes) timer = setTimeout(() => { if (changed) dirty(); else bar.hidden = true; }, 2500);
  };
  const dirty = () => { changed = true; tell("", D.unsaved); };
  addEventListener("beforeunload", (e) => { if (changed) e.preventDefault(); });
  const post = async (body, done, to = "/api/filter") => {
    tell(" mut", D.working);
    try {
      const r = await fetch(to, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && body.models) changed = false;
      if (r.ok) tell(" ok", done, true); else tell(" bad", j.driven ? D.byai : D.failed + ": " + (j.error || ("HTTP " + r.status)));
      return r.ok;
    } catch (err) { tell(" bad", D.failed + ": " + D.unreachable); return false; }
  };
  // The apps a list holds for, as boxes: every app there is, and the ones that connect later.
  const holds = (l, a) => { const is = (p) => p === "*" || p.toLowerCase() === a.toLowerCase(), only = l.filter((x) => x[0] !== "!"); return !l.some((x) => x[0] === "!" && is(x.slice(1))) && (!only.length || only.some(is)); };
  const apps = (box, list, changed) => {
    const make = (name, label, on) => { const l = document.createElement("label"), c = document.createElement("input"); c.type = "checkbox"; c.name = "app"; c.checked = on; c.disabled = data.off; c.dataset.app = name; l.append(c, label); return l; };
    box.querySelector(".apps").replaceChildren(...data.known.map((a) => make(a.name, a.name + (a.pc ? " (PC)" : ""), holds(list, a.name))),
      make("", D.others, !list.length || list.every((x) => x[0] === "!") && !list.includes("!*") || list.includes("*")));
    const read = () => {
      const c = [...box.querySelectorAll("[name=app]")], rest = c.pop();
      const on = c.filter((x) => x.checked).map((x) => x.dataset.app), out = c.filter((x) => !x.checked).map((x) => x.dataset.app);
      return rest.checked ? out.map((x) => "!" + x) : on.length ? on : ["!*"];
    };
    const say = () => {
      const l = read(), a = l.map((x) => x.replace(/^!/, "")).join(", ");
      box.querySelector(".which").textContent = !l.length ? D.all : l[0] === "!*" ? D.noapp : (l[0][0] === "!" ? D.except : D.only).replace("{a}", () => a);
    };
    box.querySelector(".apps").addEventListener("change", () => { say(); changed(); });
    say();
    return read;
  };
  const whole = F.querySelector("#apps");
  const wholeApps = apps(whole, data.apps, () => post({ apps: wholeApps() }, D.switched));
  master.addEventListener("change", async () => {
    if (!await post({ enabled: master.checked }, D.switched)) master.checked = !master.checked;
    count();
  });
  // How far it goes: each choice acts at once, as the other switches do.
  const code = [...F.querySelectorAll("[data-far=scripts]")];
  let ran = code.find((x) => x.checked);
  for (const box of F.querySelectorAll("[data-far]")) box.addEventListener("change", async () => {
    const k = box.dataset.far, on = box.checked;
    if (k === "scripts") { if (await post({ cover: { scripts: box.value } }, D.switched)) ran = box; else ran.checked = true; }
    else if (!await post(k === "phone" ? { phone: on } : { cover: { [k]: on } }, D.switched)) box.checked = !on;
  });
  // The models: the ones in use, the recommended ones, and what the price list has.
  const known = new Map();
  for (const m of [...data.models, ...data.standard]) if (!known.has(m.id)) known.set(m.id, { id: m.id, name: m.id, free_only: m.free_only === true });
  const slots = [...F.querySelectorAll("[name=model]")];
  const fill = () => {
    for (const s of slots) {
      const now = s.options.length ? s.value : (data.models[slots.indexOf(s)] || { id: "" }).id;
      s.replaceChildren(new Option(D.nomodel, ""), ...[...known.values()].map((m) => new Option(m.name
        + (m.usd === undefined ? "" : m.free ? " · " + D.free : m.call ? " · $" + m.call + " " + D.percall : " · $" + m.usd + " " + D.per) + (data.standard.some((x) => x.id === m.id) ? " · " + D.standard : ""), m.id)));
      s.value = now;
    }
  };
  fill();
  fetch("/api/filter/models").then((r) => r.ok ? r.json() : { models: [] }).then((j) => {
    for (const m of j.models) known.set(m.id, { id: m.id, name: m.name, usd: m.usd_per_million === null ? undefined : m.usd_per_million, call: m.usd_per_call, free: m.free, free_only: m.free });
    fill();
  }).catch(() => {});
  F.addEventListener("input", (e) => { if (!e.target.dataset.far && !["master", "on", "example", "app"].includes(e.target.name)) dirty(); });
  const add = (r) => {
    const row = tpl.content.firstElementChild.cloneNode(true);
    row.querySelector("[name=kind]").value = r.action !== undefined ? "action" : "text";
    row.querySelector("[name=name]").value = r.name || "";
    row.querySelector("[name=meaning]").value = r.action !== undefined ? r.action : r.text || "";
    row.querySelector("[name=do]").value = r.do || "remove";
    row.querySelector("[name=sites]").value = (r.sites || []).join(", ");
    const on = row.querySelector("[name=on]");
    on.checked = r.enabled !== false;
    row.saved = r.saved;
    on.addEventListener("change", async () => {
      if (row.saved === undefined) dirty();
      else if (!await post({ switch: { name: row.saved, enabled: on.checked } }, D.switched)) on.checked = !on.checked;
      count();
    });
    const sites = row.querySelector("[name=sites]"), where = () => { row.querySelector(".where").textContent = sites.value.trim() || D.allsites; };
    sites.addEventListener("input", where); where();
    row.apps = apps(row, r.apps || [], dirty);
    row.keep = { remove_at: r.remove_at, unsure_at: r.unsure_at };
    row.querySelector("[name=kind]").addEventListener("change", () => show(row));
    row.querySelector("[name=do]").addEventListener("change", () => sum(row));
    row.querySelector("[name=edit]").addEventListener("click", () => unfold(row, row.querySelector(".more").hidden));
    unfold(row, r.saved === undefined);
    row.querySelector("[name=drop]").addEventListener("click", () => { row.remove(); count(); dirty(); });
    show(row); list.append(row); count();
    return row;
  };
  data.rules.forEach((r) => add({ ...r, saved: r.name }));
  count();
  const lock = F.querySelector("[name=lock]"), unlock = F.querySelector("[name=unlock]");
  if (lock) lock.addEventListener("click", async () => {
    if (changed) { tell(" bad", D.lockfirst); return; }
    if (await post({ locked: true }, D.switched)) location.reload();
  });
  if (unlock) unlock.addEventListener("click", async () => {
    if (changed) { tell(" bad", D.lockfirst); return; }
    if (await post({}, D.switched, data.unlock)) location.reload();
  });
  if (!data.locked) F.querySelector("[name=add]").addEventListener("click", () => { add({}).querySelector("[name=name]").focus(); dirty(); });
  if (!data.locked) F.querySelector("[name=example]").addEventListener("change", (e) => { const x = data.examples[Number(e.target.value)]; e.target.value = ""; if (x) { add(x); dirty(); } });
  F.querySelector("[name=revert]").addEventListener("click", () => { changed = false; location.reload(); });
  F.querySelector("[name=save]").addEventListener("click", async (e) => {
    const v = (row, n) => row.querySelector("[name=" + n + "]").value.trim();
    let wrong = "";
    const say = (text, n, s) => { wrong = wrong || text.replace("{n}", n).replace("{s}", () => s); };
    const rules = [...list.children].map((row, i) => {
      const act = v(row, "kind") === "action";
      // A pasted address counts as its host.
      const sites = v(row, "sites").split(/[\\s,]+/).filter(Boolean).map((x) => x.replace(/^(!?)[a-z]+:\\/\\//i, "$1").replace(/[/?#:].*$/, "").toLowerCase());
      for (const x of sites) if (!/^(\\*|!?(\\*\\.)?[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?)$/.test(x)) { say(D.badsite, i + 1, x); unfold(row, true); }
      // One of the two is enough: only a name is also the meaning, and a meaning's first sentence is also the name.
      const meaning = v(row, "meaning") || v(row, "name");
      const name = v(row, "name") || meaning.split(/[.!?]\\s|\\n/)[0].slice(0, 40).replace(/[.!?\\s]+$/, "") || meaning.slice(0, 40);
      if (!meaning) { say(D.empty, i + 1, ""); unfold(row, true); }
      return { name, ...(row.querySelector("[name=on]").checked ? {} : { enabled: false }), ...(sites.length ? { sites } : {}), ...(row.apps().length ? { apps: row.apps() } : {}), [act ? "action" : "text"]: meaning, do: v(row, "do"),
        ...(!act && row.keep.remove_at !== undefined ? { remove_at: row.keep.remove_at } : {}), ...(!act && row.keep.unsure_at !== undefined ? { unsure_at: row.keep.unsure_at } : {}) };
    });
    const models = [...new Set(slots.map((s) => s.value).filter(Boolean))].map((id) => ({ id, ...(known.get(id).free_only ? { free_only: true } : {}) }));
    if (!models.length) wrong = wrong || D.pick;
    const body = { ...(data.locked ? {} : { rules }), models, on_error: F.querySelector("[name=hide]").value, monthly_usd: Number(F.querySelector("[name=usd]").value) };
    if (wrong) { tell(" bad", wrong); return; }
    e.target.disabled = true;
    // The server puts a name on one line: the switch needs it as it was stored.
    if (await post(body, D.saved)) [...list.children].forEach((row, i) => { row.saved = rules[i].name.replace(/\\s+/g, " ").trim(); });
    e.target.disabled = false;
  });
}
`;

/** A padlock, in the text's colour. */
const LOCK = '<svg class="lock" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg>';

const icon = (d: string): string => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const FAR_ICONS = {
  shots: icon('<path d="M4 8a2 2 0 0 1 2-2h1.6l1.2-2h6.4l1.2 2H18a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><circle cx="12" cy="12.5" r="3.4"/>'),
  search: icon('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>'),
  links: icon('<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
  phone: icon('<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>'),
  code: icon('<path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5"/>'),
};

/** JSON inside a script element: "<" cannot end it. */
const inScript = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");

function statsPart(t: typeof T[Lang], s: MonthStats): string {
  const rows = Object.entries(s.models);
  const sec = (ms: number): string => esc(t.sec.replace("{s}", (ms / 1000).toFixed(1)));
  const tile = (label: string, value: string): string => `<div><span class="hint">${esc(label)}</span><b>${value}</b></div>`;
  const head = `<div class="head sect" id="s-stats"><h2>${esc(t.stats)}</h2></div>`;
  if (rows.length === 0) return `${head}<p class="mut">${esc(t.noStats)}</p>`;
  return `${head}<div class="tiles">${tile(t.pages, String(s.pages))}${tile(t.removed, String(s.removed))}${tile(t.added, s.pages > 0 ? sec(s.page_ms / s.pages) : "-")}${tile(t.usd, `$${rows.reduce((a, [, m]) => a + m.usd, 0).toFixed(4)}`)}</div>`
    + `<div style="overflow-x:auto"><table id="stats"><thead><tr>${[t.model, t.calls, t.failed2, t.avg, t.questions, t.usd].map((x) => `<th>${esc(x)}</th>`).join("")}</tr></thead><tbody>`
    + rows.map(([id, m]) => `<tr><td>${esc(id)}</td><td>${m.calls}</td><td>${m.failed}</td><td>${m.calls > m.failed ? sec(m.ms / (m.calls - m.failed)) : "-"}</td><td>${m.questions}</td><td>$${m.usd.toFixed(4)}</td></tr>`).join("") + `</tbody></table></div>`;
}

export function filterPage(lang: Lang, v: FilterView, nonce: string, o: { pending?: number; full?: boolean; hub?: boolean } = {}): string {
  const t = T[lang];
  const off = o.full === false || v.attached ? " disabled" : "";
  const option = (value: string, label: string, kind?: string, chosen = false): string => `<option value="${value}"${kind ? ` data-for="${kind}"` : ""}${chosen ? " selected" : ""}>${esc(label)}</option>`;
  const field = (label: string, control: string, hint = ""): string => `<label class="f"><span>${esc(label)}</span>${control}${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</label>`;
  const row = `<div class="card rule">`
    + `<div class="name"><input type="checkbox" class="sw" name="on" aria-label="${esc(t.use)}" title="${esc(t.use)}"${off}><input name="name" maxlength="60" aria-label="${esc(t.name)}" placeholder="${esc(t.name)}"${off}><button type="button" class="sec" name="edit" aria-expanded="false">${esc(t.edit)}</button></div>`
    + `<p class="sum"><span class="badge kind"></span> <span class="then"></span> · <span class="where"></span> · <span class="which"></span></p>`
    + `<div class="more" hidden><div class="two">${field(t.kind, `<select name="kind"${off}>${option("text", t.text)}${option("action", t.action)}</select>`)}`
    + `${field(t.then, `<select name="do"${off}>${option("remove", t.remove, "text")}${option("mark", t.mark, "text")}${option("ask", t.ask, "action")}${option("deny", t.deny, "action")}${option("allow", t.allow, "action")}</select>`)}</div>`
    + field(t.meaning, `<textarea name="meaning" rows="2" maxlength="1000"${off}></textarea>`, t.meaningHint)
    + `<div class="two">${field(t.sites, `<input name="sites" spellcheck="false" placeholder="${esc(t.allSites)}"${off}>`, t.sitesHint)}`
    + `<div class="f appsof"><b>${esc(t.apps)}</b><div class="chips apps"></div></div></div>`
    + `<div class="end"><button type="button" class="quiet" name="drop"${off}>${esc(t.drop)}</button></div></div></div>`;
  const attrs = Object.entries({
    empty: t.empty, badsite: t.badsite, working: t.working, failed: t.failed, unreachable: t.unreachable, saved: t.saved, switched: t.switched, unsaved: t.unsaved, nomodel: t.noModel, free: t.free, per: t.per, percall: t.perCall,
    others: t.others, all: t.all, noapp: t.noApp, except: t.except, only: t.only, standard: t.standard, pick: t.pick, count: t.count, lockfirst: t.lockFirst, byai: t.byAi, off: t.masterOff, allsites: t.allSites, edit: t.edit, fold: t.fold,
  }).map(([k, x]) => ` data-${k}="${esc(x)}"`).join("");
  const when = (ms: number): string => new Date(ms).toLocaleString(lang === "ko" ? "ko-KR" : "en-US", { dateStyle: "short", timeStyle: "short" });
  const head = (id: string, title: string, more = ""): string => `<div class="head sect" id="s-${id}"><h2>${esc(title)}</h2>${more}</div>`;
  const body = `<h1>${esc(t.title)}</h1>${nav(lang, "/filter", o.pending, o.hub ?? false)}<div id="cf"${attrs}><p class="sub">${esc(t.intro)}</p>`
    + (o.full === false ? `<p class="warn" role="alert">${esc(t.keysOnly)}</p>` : "")
    + (v.attached ? `<p class="warn">${esc(t.attached)}</p>` : !v.key ? `<p class="warn">${esc(t.noKey)}</p>` : "")
    + `<div class="jump" role="navigation" aria-label="${esc(t.title)}">${([["rules", t.rules], ["far", t.far], ["models", t.models], ["stats", t.statsNav], ...(v.locked ? [] : [["recent", t.recentNav]])] as string[][]).map(([id, label]) => `<a href="#s-${id}">${esc(label!)}</a>`).join("")}</div>`
    + `<div class="card"><label class="line"><div><b>${esc(t.master)}</b><span class="hint" id="state"></span></div><input type="checkbox" class="sw" name="master"${v.enabled ? " checked" : ""}${off}></label>`
    + `<div class="line top" id="apps"><div class="f"><div><b>${esc(t.apps)}</b><span class="hint which"></span></div><div class="chips apps"></div></div></div></div>`
    + (v.locked
      ? head("rules", t.rules) + `<div id="rules"></div><div class="card locked">${LOCK}<div><b>${esc(t.lockedTitle)}</b><span class="hint">${esc(t.lockedText.replace("{m}", String(v.count.all)).replace("{n}", String(v.count.on)))}</span></div><button type="button" class="sec" name="unlock"${off}>${esc(t.unlock)}</button></div>`
      : head("rules", t.rules, `<select name="example" aria-label="${esc(t.example)}"${off}><option value="">${esc(t.example)}</option>${EXAMPLES[lang].map((x, i) => option(String(i), x.name)).join("")}</select><button type="button" class="sec" name="add"${off}>+ ${esc(t.add)}</button><button type="button" class="sec" name="lock" title="${esc(t.lockHint)}"${off}>${LOCK}${esc(t.lock)}</button>`)
        + `<div id="rules"></div><p class="mut" id="none">${esc(t.none)}</p><p class="hint">${esc(t.privacy)}</p>`)
    + head("far", t.far, `<span class="hint">${esc(t.farHint)}</span>`)
    + `<div class="grid">${(["shots", "search", "links", "phone"] as const).map((k) => {
      const [name, on] = k === "phone" ? ["phone", v.phone] : k === "shots" ? ["screenshots", v.cover.screenshots] : [k, v.cover[k]];
      return `<label class="card far"><span class="ic">${FAR_ICONS[k]}</span><b>${esc(t[k])}</b><input type="checkbox" class="sw" data-far="${name}"${on ? " checked" : ""}${off}><span class="hint">${esc(t[`${k}Hint`])}</span></label>`;
    }).join("")}<fieldset class="card far wide"><legend class="sr">${esc(t.code)}</legend><span class="ic">${FAR_ICONS.code}</span><b>${esc(t.code)}</b><span class="hint">${esc(t.codeHint)}</span><div class="picks">`
    + ([["filter", t.codeFilter, t.codeFilterHint], ["block", t.codeBlock, t.codeBlockHint]] as const).map(([k, label, hint]) => `<label class="pick"><input type="radio" name="scripts" data-far="scripts" value="${k}"${v.cover.scripts === k ? " checked" : ""}${off}><b>${esc(label)}</b><span class="hint">${esc(hint)}</span></label>`).join("") + `</div></fieldset></div>`
    + head("models", t.models)
    + `<div class="card"><b>${esc(t.order)}</b><p class="hint">${esc(t.modelHint)}</p><div class="models">${Array.from({ length: Math.max(4, v.models.length) }, (_, i) => `<label class="order"><i>${i + 1}</i><select name="model" aria-label="${esc(t.model)} ${i + 1}"${off}></select></label>`).join("")}</div></div>`
    + `<div class="grid"><label class="card part"><b>${esc(t.limit)}</b><span class="hint">${esc(t.cost.replace("{c}", v.spent_usd.toFixed(3)))}</span><span class="money">$ <input name="usd" type="number" min="0" max="1000" step="0.5" value="${esc(String(v.monthly_usd))}"${off}></span></label>`
    + `<label class="card part"><b>${esc(t.hide)}</b><select name="hide"${off}>${option("show", t.hideNo, undefined, v.on_error === "show")}${option("hide", t.hideYes, undefined, v.on_error === "hide")}</select></label></div>`
    + statsPart(t, v.stats)
    + (v.locked ? "" : head("recent", t.recent, `<span class="hint">${esc(t.recentHint)}</span>`)
    + (v.recent.length === 0 ? `<p class="mut">${esc(t.nothing)}</p>` : `<div class="card recent">${v.recent.map((r) => `<details><summary>${esc(when(r.at))} · ${esc(r.url.slice(0, 120))} <span class="badge">${r.removed.length}</span></summary><ul class="det">`
      + r.removed.map((x) => `<li><b>${esc(x.rule)}</b> <span class="mut">${x.p !== undefined ? `${Math.round(x.p * 100)}%` : esc(t.with)}</span> ${esc(x.text.slice(0, 400))}</li>`).join("") + `</ul></details>`).join("")}</div>`))
    + `<div class="bar" hidden><p class="st" role="status"></p><button type="button" class="sec" name="revert">${esc(t.revert)}</button><button type="button" name="save"${off}>${esc(t.save)}</button></div>`
    + `</div><template id="rule">${row}</template><script type="application/json" id="cf-data" nonce="${esc(nonce)}">${inScript({ off: off !== "", ...(v.locked ? { locked: v.count, unlock: UNLOCK_PATH } : {}), apps: v.apps, known: v.known, rules: v.rules, examples: EXAMPLES[lang], models: v.models, standard: DEFAULT_CONFIG.filters.models })}</script>`;
  return layout(lang, t.title, body, nonce, SCRIPT);
}
