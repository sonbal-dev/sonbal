// Site rules: declarative YAML that tells the web reader how to treat one site (rewrite the address, pick the content,
// force a renderer or a format). Built-in rules ship in builtin-rules.ts; user rules live in <home>/web/<id>.yaml and
// replace a built-in rule with the same id. This is an extension point: users and AI add rules with web_rule_add.
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { LineCounter, parseDocument, stringify } from "yaml";
import { z } from "zod";
import { writeAtomic } from "../attach/mirror.js";
import { ID_PATTERN } from "../connectors/schema.js";
import { yamlErrorLines } from "../core/config.js";
import { SITE_NAME_PATTERN } from "../core/site.js";
import type { Logger } from "../core/log.js";
import type { Paths } from "../core/paths.js";
import { BUILTIN_RULES } from "./builtin-rules.js";
import type { WebFormat } from "./sniff.js";

/** A path template longer than this is refused. */
export const MAX_TEMPLATE_CHARS = 200;
/** A pathname longer than this matches no path template (rules without `paths` still match by host). */
const MAX_MATCHED_CHARS = 2000;
const MAX_RULE_BYTES = 64 * 1024;
const REFRESH_EVERY_MS = 1000;

const FORMATS = ["html", "pdf", "hwp", "hwpx", "docx", "odt", "pptx", "xls", "xlsx", "image", "json", "text", "binary"] as const satisfies readonly WebFormat[];

const EXAMPLE = 'for example "/{blogId}/{logNo}", "/PostView.naver", "/pdf/*" or "/docs/**"';
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const escapeLiteral = (t: string): string => t.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
// Characters URL.pathname percent-encodes (controls, space, " # < > ? ^ `, DEL and non-ASCII), so a literal written as
// plain text ("/블로그") matches the encoded pathname. Escapes the user already wrote (%EB...) are kept, in upper case.
const PATH_ENCODED = /[\u0000-\u001f "#<>?^`\u007f-\u{10ffff}]/gu;
/** Percent escapes in upper case ("%eb" -> "%EB"): template literals and pathnames are compared in this form. */
const upperEscapes = (t: string): string => t.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase());
const encodeLiteral = (t: string): string =>
  upperEscapes(t).replace(PATH_ENCODED, (c) => Array.from(new TextEncoder().encode(c), (b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join(""));

/**
 * A path template, matched on the pathname only: literal segments; {name} is one segment, captured (a literal segment may
 * hold one {name} with literal text around it, like "item-{id}.html"); * is one segment, not captured; ** is the rest of
 * the path and only allowed as the last segment. It compiles to an anchored regex made of escaped literals, ([^/]+) and
 * one trailing .*, which cannot backtrack badly (a regex from a user is never run).
 */
export function compileTemplate(t: string): { re: RegExp; names: string[] } | { error: string } {
  if (t.length > MAX_TEMPLATE_CHARS) return { error: `template is longer than ${MAX_TEMPLATE_CHARS} characters` };
  if (!t.startsWith("/")) return { error: `a path template starts with "/", ${EXAMPLE}` };
  const segs = t.slice(1).split("/");
  if (segs.length > 1 && segs[segs.length - 1] === "") segs.pop();   // a trailing slash is ignored
  const names: string[] = [];
  let re = "^";
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    if (seg === "" && !(segs.length === 1)) return { error: `empty segment in the template, ${EXAMPLE}` };
    if (seg === "**") {
      if (!last) return { error: `"**" is only allowed as the last segment, ${EXAMPLE}` };
      re += "(?:/.*)?";
      continue;
    }
    if (seg === "") { re += "/"; continue; }
    if (seg === "*") { re += "/[^/]+"; continue; }
    if (seg.includes("*")) return { error: `"*" must be a whole segment, ${EXAMPLE}` };
    const parts = seg.split(/(\{[^{}]*\})/);
    let holes = 0, body = "";
    for (const p of parts) {
      if (p.startsWith("{") && p.endsWith("}") && p.length >= 2) {
        const name = p.slice(1, -1);
        if (!NAME.test(name)) return { error: `"${p}" is not a valid {name}, ${EXAMPLE}` };
        if (names.includes(name)) return { error: `{${name}} is used twice` };
        if (++holes > 1) return { error: `only one {name} per segment, ${EXAMPLE}` };
        names.push(name);
        body += "([^/]+)";
      } else {
        if (/[{}]/.test(p)) return { error: `unbalanced "{" or "}" in the template, ${EXAMPLE}` };
        body += escapeLiteral(encodeLiteral(p));
      }
    }
    re += "/" + body;
  }
  return { re: new RegExp(re + "/?$"), names };
}

const pattern = z.string().min(1).superRefine((p, ctx) => {
  const r = compileTemplate(p);
  if ("error" in r) ctx.addIssue({ code: "custom", message: r.error });
});
const selector = z.string().min(1);
const host = z.string().min(1).regex(/^[a-z0-9.-]+$/i, "a host name such as example.com (no scheme, port or path)");

/** The most text one rule's `browser.recipes` may hold (it goes to the AI as a hint, once per session and host). */
export const MAX_RECIPES_CHARS = 4000;
const dialogPolicy = z.union([z.enum(["accept", "dismiss", "ask"]), z.object({ text: z.string() }).strict()]);
const BROWSER = z.object({
  /** Plain-text tips for the AI working on this site; the browser tools say them once per session and host. */
  recipes: z.string().max(MAX_RECIPES_CHARS).optional(),
  /** How to sign in on this site (read by the sign-in help, B3). */
  login: z.object({
    /** The sign-in page (browser_login with a site and no url opens it). */
    url: z.string().url().refine((u) => /^https?:\/\//i.test(u), "an http or https address").optional(),
    /** The site sign-in entry (`site.<name>.*`) used on this rule's pages. */
    site: z.string().regex(SITE_NAME_PATTERN, "a site name: letters, digits, _ and -").optional(),
    /** The selector of the one-time code field, when the page's own markup does not say. */
    otp: selector.optional(),
    submit: selector.optional(), success_url: z.string().min(1).optional(), success_text: z.string().min(1).optional(),
  }).strict().optional(),
  /** How JavaScript dialogs on this site are answered: above the config's site policy, below the session's and the call's. */
  dialogs: z.object({
    alert: dialogPolicy.optional(), confirm: dialogPolicy.optional(), prompt: dialogPolicy.optional(), beforeunload: dialogPolicy.optional(),
  }).strict().optional(),
  /** Quiet mode: no engine and no Runtime.enable on this site (design 5 9.3). */
  quiet: z.boolean().optional(),
}).strict();

const SCHEMA = z.object({
  id: z.string().regex(ID_PATTERN, "lowercase letters, digits and underscores"),
  match: z.object({ hosts: z.array(host).min(1), paths: z.array(pattern).optional(),
    /** Query parameters with these exact values. The address's other parameters go on to the rewritten one. */
    query: z.record(z.string().min(1), z.string()).optional() }).strict(),
  rewrite: z.string().min(1).optional(),
  extract: z.object({
    main: selector.optional(), title: selector.optional(),
    image_attr: z.array(z.string().min(1)).optional(), drop: z.array(selector).optional(), last: z.array(selector).optional(),
    /** A link that opens its page by script (onclick="openViewer('123','')"): what the onclick starts with, {name} for a value, and the address it stands for. */
    links: z.array(z.object({ onclick: z.string().min(1).regex(/\{\w+\}/, "with {name} where the value stands"), href: z.string().regex(/^https?:\/\//i, "an http or https address") }).strict()).optional(),
  }).strict().optional(),
  render: z.enum(["never", "auto", "always"]).optional(),
  wait: z.object({
    until: z.enum(["load", "domcontentloaded", "networkidle"]),
    extra_ms: z.number().int().min(0).max(60_000).optional(),
  }).strict().optional(),
  min_text: z.number().int().min(0).optional(),
  /** The web reader's: the site needs a signed-in browser. Not the same as `browser.login`, which is how the browser tools sign in. */
  login: z.boolean().optional(),
  /** false: the site punishes non-browser requests (it blocks the network for a while): read in the browser first. */
  direct: z.boolean().optional(),
  format: z.enum(FORMATS).optional(),
  /** What the browser tools take from this rule (tips, sign-in, dialog policies). The web reader ignores it. */
  browser: BROWSER.optional(),
}).strict();

export type WebRule = z.infer<typeof SCHEMA>;

/** A rule that holds only `match` and `browser` is for the browser tools alone: the web reader does not match it (P33). */
const forReader = (r: WebRule): boolean => r.browser === undefined || Object.keys(r).some((k) => k !== "id" && k !== "match" && k !== "browser");

export class WebRuleError extends Error {
  constructor(message: string, readonly errors: Array<{ line?: number; message: string }> = [{ message }]) { super(message); }
}

const where = (e: { line?: number; message: string }): string => (e.line !== undefined ? `line ${e.line}: ${e.message}` : e.message);

/** Parses and validates one rule. `expectedId` is the file name without extension; the rule's own id must equal it. */
export function parseRule(text: string, expectedId?: string): WebRule {
  if (Buffer.byteLength(text) > MAX_RULE_BYTES) throw new WebRuleError(`the rule is over ${MAX_RULE_BYTES / 1024} KB`);
  const lc = new LineCounter();
  const doc = parseDocument(text.replace(/^\uFEFF/, ""), { lineCounter: lc });
  const fail = (errors: Array<{ line?: number; message: string }>): never => {
    throw new WebRuleError(errors.map(where).join("; "), errors);
  };
  if (doc.errors.length) return fail(yamlErrorLines(doc, lc, []));
  const raw: unknown = doc.toJS();
  if (raw === null || raw === undefined) return fail([{ message: "the rule is empty" }]);
  if (typeof raw !== "object" || Array.isArray(raw)) return fail([{ line: 1, message: "a rule must be a YAML mapping" }]);
  const parsed = SCHEMA.safeParse(raw);
  if (!parsed.success) {
    const issues: Array<{ path: PropertyKey[]; message: string }> = [];
    for (const i of parsed.error.issues) {
      if (i.code === "unrecognized_keys") for (const k of i.keys) issues.push({ path: [...i.path, k], message: "unknown key" });
      else issues.push({ path: i.path, message: i.message });
    }
    return fail(yamlErrorLines(doc, lc, issues));
  }
  const rule = parsed.data;
  if (expectedId !== undefined && rule.id !== expectedId) {
    return fail([{ message: `id: "${rule.id}" must equal the rule id "${expectedId}"` }]);
  }
  if (rule.rewrite !== undefined) {
    // A rewrite must be an http(s) address once its placeholders are filled; check with a dummy value.
    const probe = rule.rewrite.replace(PLACEHOLDER, "x");
    let ok = false;
    try { ok = /^https?:$/.test(new URL(probe).protocol); } catch { /* not a URL */ }
    if (!ok) return fail([{ message: "rewrite: must be an http(s) address (placeholders like {blogId} are allowed)" }]);
  }
  return rule;
}

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

interface Entry { rule: WebRule; source: "user" | "builtin"; templates: Array<{ re: RegExp; names: string[] }> | undefined }

const compile = (rule: WebRule): Entry["templates"] =>
  rule.match.paths?.map((p) => { const c = compileTemplate(p); if ("error" in c) throw new WebRuleError(c.error); return c; });

const decode = (v: string): string => { try { return decodeURIComponent(v); } catch { return v; } };

/** The rewritten address, or undefined when a placeholder cannot be filled (the rule then does not apply). */
function rewriteUrl(rule: WebRule, url: URL, groups: Record<string, string | undefined>): string | undefined {
  if (rule.rewrite === undefined) return url.toString();
  let missing = false;
  const template = rule.rewrite;
  const out = template.replace(PLACEHOLDER, (_m, name: string, ...rest: unknown[]) => {
    const v = (Object.hasOwn(groups, name) ? groups[name] : undefined) ?? url.searchParams.get(name) ?? undefined;
    if (v === undefined || v === "") { missing = true; return ""; }
    // Right after the host the value is a whole path ("https://www.sec.gov{doc}"): it must be one, or it would change the host.
    if (/^https?:\/\/[^/?#]+$/.test(template.slice(0, rest.find((x): x is number => typeof x === "number")))) {
      if (!/^\/(?!\/)/.test(v) || v.includes("\\")) { missing = true; return ""; }
      return v.split("/").map(encodeURIComponent).join("/");
    }
    return encodeURIComponent(v);
  });
  if (missing) return undefined;
  try {
    const to = new URL(out);
    if (rule.match.query !== undefined) for (const [k, v] of url.searchParams) if (!Object.hasOwn(rule.match.query, k) && !to.searchParams.has(k)) to.searchParams.append(k, v);
    return to.toString();
  } catch { return undefined; }
}

/** Emits "changed" after the set of user rules changed (the hub mirrors them to attached PCs). */
export class WebRules extends EventEmitter {
  private entries: Entry[] = [];
  private users = new Map<string, { rule: WebRule; text: string }>();
  private signature = "";
  private checkedAt = 0;

  /** File name -> "mtime:size" of a broken file already reported, so a change is reported once. */
  private reported = new Map<string, string>();

  private constructor(
    private readonly paths: Paths, private readonly log?: Pick<Logger, "warn">,
    private readonly notify?: (message: string) => void,
  ) { super(); }

  /** `notify` is told (once per change of the file) about a user rule file that does not load. */
  static load(paths: Paths, log?: Pick<Logger, "warn">, notify?: (message: string) => void): WebRules {
    const r = new WebRules(paths, log, notify);
    r.reload();
    return r;
  }

  /** Reads <home>/web again. A file that does not load is skipped with a warning (the built-in rule, if any, stays). */
  reload(): void {
    const users = new Map<string, { rule: WebRule; text: string }>();
    let names: string[] = [];
    try { names = readdirSync(this.paths.web).filter((n) => n.endsWith(".yaml")).sort(); } catch { /* no folder yet */ }
    const stillBroken = new Set<string>();
    for (const n of names) {
      const id = n.slice(0, -5);
      try {
        const text = readFileSync(join(this.paths.web, n), "utf8");
        users.set(id, { rule: parseRule(text, id), text });
      } catch (e) {
        stillBroken.add(n);
        const sig = this.fileSignature(n);
        const message = `Site rule file ${n.slice(0, 80)} was not loaded: ${e instanceof Error ? e.message : String(e)}`
          + (Object.hasOwn(BUILTIN_RULES, id) ? ` The built-in rule "${id}" stays active.` : "");
        this.log?.warn(message);
        if (this.reported.get(n) !== sig) { this.reported.set(n, sig); this.notify?.(message); }
      }
    }
    for (const n of [...this.reported.keys()]) if (!stillBroken.has(n)) this.reported.delete(n);
    const before = JSON.stringify(this.defs());
    this.users = users;
    const entries: Entry[] = [];
    for (const { rule } of users.values()) entries.push({ rule, source: "user", templates: compile(rule) });
    for (const [id, text] of Object.entries(BUILTIN_RULES)) {
      if (users.has(id)) continue;
      const rule = parseRule(text, id);
      entries.push({ rule, source: "builtin", templates: compile(rule) });
    }
    this.entries = entries;
    this.signature = this.folderSignature();
    this.checkedAt = Date.now();
    if (JSON.stringify(this.defs()) !== before) this.emit("changed");
  }

  /** Picks up a rule file the user edited by hand (checked at most once a second). */
  private refresh(): void {
    const now = Date.now();
    if (now - this.checkedAt < REFRESH_EVERY_MS) return;
    this.checkedAt = now;
    if (this.folderSignature() !== this.signature) this.reload();
  }

  private fileSignature(n: string): string {
    try { const s = statSync(join(this.paths.web, n)); return `${s.mtimeMs}:${s.size}`; } catch { return ""; }
  }

  private folderSignature(): string {
    try {
      return readdirSync(this.paths.web).filter((n) => n.endsWith(".yaml")).sort().map((n) => `${n}:${this.fileSignature(n)}`).join("|");
    } catch { return ""; }
  }

  /** Rules that apply, user rules first, then built-ins; the first whose host and path match (and whose rewrite can be filled) wins. A rule that only holds `browser` is not the reader's. */
  match(url: URL): { rule: WebRule; url: string } | undefined {
    return this.find(url, (r) => forReader(r), true);
  }

  /** The first rule with a `browser` field that matches the address (host and path; a rewrite plays no part). */
  matchBrowser(url: URL): { rule: WebRule; url: string } | undefined {
    return this.find(url, (r) => r.browser !== undefined, false);
  }

  /** The hosts of every rule that says `browser: {quiet: true}` (paths ignored: a quiet path makes its whole host count), lowercase. */
  quietHosts(): string[] {
    this.refresh();
    return this.entries.filter((e) => e.rule.browser?.quiet === true).flatMap((e) => e.rule.match.hosts.map((h) => h.toLowerCase()));
  }

  /** The first rule (user rules first, then built-ins) whose `browser.login.site` is `site`. */
  loginRuleForSite(site: string): WebRule | undefined {
    this.refresh();
    return this.entries.find((e) => e.rule.browser?.login?.site === site)?.rule;
  }

  /** The rules for a host that give browser `recipes` (user rules first, then built-ins), whatever their paths: for help("browser", site). */
  recipesFor(host: string): { id: string; source: "user" | "builtin"; paths?: string[]; recipes: string }[] {
    this.refresh();
    const h = host.toLowerCase();
    const out: { id: string; source: "user" | "builtin"; paths?: string[]; recipes: string }[] = [];
    for (const e of this.entries) {
      const recipes = e.rule.browser?.recipes;
      if (recipes === undefined || recipes === "" || !e.rule.match.hosts.some((x) => x.toLowerCase() === h)) continue;
      out.push({ id: e.rule.id, source: e.source, ...(e.rule.match.paths !== undefined ? { paths: e.rule.match.paths } : {}), recipes });
    }
    return out;
  }

  private find(url: URL, wanted: (r: WebRule) => boolean, rewrite: boolean): { rule: WebRule; url: string } | undefined {
    this.refresh();
    const host = url.hostname.toLowerCase();
    const subject = upperEscapes(url.pathname);
    const tooLong = subject.length > MAX_MATCHED_CHARS;
    for (const e of this.entries) {
      if (!wanted(e.rule)) continue;
      if (!e.rule.match.hosts.some((h) => h.toLowerCase() === host)) continue;
      if (Object.entries(e.rule.match.query ?? {}).some(([k, v]) => url.searchParams.get(k) !== v)) continue;
      let groups: Record<string, string | undefined> = {};
      if (e.templates) {
        if (tooLong) continue; // too long to match a path template: no match (never a match on a cut-off part)
        let hit: { re: RegExp; names: string[]; m: RegExpExecArray } | undefined;
        for (const t of e.templates) { const m = t.re.exec(subject); if (m) { hit = { ...t, m }; break; } }
        if (!hit) continue;
        groups = Object.fromEntries(hit.names.map((n, i) => [n, decode(hit!.m[i + 1] ?? "")]));
      }
      if (!rewrite) return { rule: e.rule, url: url.toString() };
      const out = rewriteUrl(e.rule, url, groups);
      if (out === undefined) continue;
      return { rule: e.rule, url: out };
    }
    return undefined;
  }

  /** Adds or replaces a user rule and applies it at once. Throws WebRuleError (with the YAML line and field path) for a bad rule. */
  add(id: string, definition: string | Record<string, unknown>): { builtinReplaced: boolean } {
    if (!ID_PATTERN.test(id)) throw new WebRuleError(`id "${id}" must be lowercase letters, digits and underscores`);
    const text = typeof definition === "string" ? definition : stringify(definition);
    parseRule(text, id);
    mkdirSync(this.paths.web, { recursive: true });
    writeAtomic(join(this.paths.web, `${id}.yaml`), text);
    this.reload();
    return { builtinReplaced: Object.hasOwn(BUILTIN_RULES, id) };
  }

  /** Removes a user rule (a built-in one with the same id is active again). False when there is no user rule with that id. */
  remove(id: string): boolean {
    if (!ID_PATTERN.test(id)) return false;
    this.reload();
    if (!this.users.has(id)) return false;
    rmSync(join(this.paths.web, `${id}.yaml`), { force: true });
    this.reload();
    return true;
  }

  /** The user rules that loaded, with their file text (for the settings mirror). */
  userDefinitions(): { id: string; text: string }[] {
    this.refresh();
    return this.defs();
  }

  private defs(): { id: string; text: string }[] {
    return [...this.users].map(([id, u]) => ({ id, text: u.text }));
  }

  isBuiltin(id: string): boolean { return Object.hasOwn(BUILTIN_RULES, id); }
}
