// Secret placeholders in text a browser command types ({{secret:demo.password}}), and the rule for where a secret may be typed.
// Pure: the vault is passed in, nothing here touches a page.
import { askKey } from "../../core/ask-key.js";
import { inspect } from "node:util";
import { parseTotp, totpCode } from "../../core/totp.js";
import { SITE_NS, siteOrigins } from "../../core/site.js";
import { SonbalError } from "../../core/types.js";
import type { Vault } from "../../core/vault.js";

/** `{{secret:<name>}}`: a name of two or three dot-separated parts, no spaces inside. */
export const PLACEHOLDER = /\{\{secret:([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2})\}\}/g;

// Anything that looks like the start of a placeholder, spaces and case included, so a near miss is refused, not typed as text.
const LOOSE_START = /\{\{\s*secret\s*:/i;

/** True for anything that contains the start of a placeholder, malformed ones included. */
export function hasPlaceholder(text: string): boolean {
  return LOOSE_START.test(text);
}

export interface SecretRef {
  /** The name as written in the placeholder. */
  name: string;
  /** The vault id: `site.<site>.<field>` or `<connector>.<profile>.<field>`. */
  id: string;
  kind: "site" | "connector";
  site?: string;
  field: string;
}

const PART = /^[A-Za-z0-9_-]+$/;

/** The vault entry a placeholder name points at. Two parts are `<site>.<field>`. */
export function refOf(name: string): SecretRef {
  const parts = name.split(".");
  if ((parts.length !== 2 && parts.length !== 3) || !parts.every((p) => PART.test(p))) {
    throw new SonbalError("bad_request", `"${name}" is not a secret name: use <site>.<field> or <connector>.<profile>.<field>.`);
  }
  if (parts.length === 2) return { name, id: `${SITE_NS}.${parts[0]}.${parts[1]}`, kind: "site", site: parts[0]!, field: parts[1]! };
  if (parts[0] === SITE_NS) return { name, id: name, kind: "site", site: parts[1]!, field: parts[2]! };
  return { name, id: name, kind: "connector", field: parts[2]! };
}

type Part = { text: string } | { ref: SecretRef; value: string };

/**
 * The text with its secrets resolved. The values are not visible to JSON.stringify, console.log or util.inspect; only
 * text() returns them, and only the gate that types them calls it.
 */
export class ResolvedText {
  readonly refs: SecretRef[];
  readonly #parts: Part[];

  constructor(parts: Part[]) {
    this.#parts = parts;
    this.refs = parts.flatMap((p) => ("ref" in p ? [p.ref] : []));
  }

  /** The pieces in order. A piece's `value` is not enumerable, so a copy or a JSON dump of it shows the ref only. */
  get parts(): Part[] {
    return this.#parts.map((p) => {
      if (!("ref" in p)) return { text: p.text };
      const o = { ref: p.ref } as { ref: SecretRef; value: string };
      Object.defineProperty(o, "value", { value: p.value, enumerable: false });
      return o;
    });
  }

  /** The joined value. */
  text(): string {
    return this.#parts.map((p) => ("ref" in p ? p.value : p.text)).join("");
  }

  toJSON(): string { return "***"; }
  toString(): string { return "***"; }
  [inspect.custom](): string { return "ResolvedText(***)"; }
}

export interface ResolveDeps {
  vault: Pick<Vault, "resolveField" | "state" | "lockedReason"> & Partial<Pick<Vault, "profiles">>;
  now: number;
}

/** A host name where a site's name belongs ("shop.example.co.kr.password"): the stored sign-in of that host, named as it is written. */
function namedByHost(shown: string, vault: ResolveDeps["vault"]): string | undefined {
  const m = /^\{\{\s*secret\s*:\s*(?:site\.)?((?:[a-z0-9-]+\.)+[a-z0-9-]+)\.([a-z0-9_]+)\s*\}\}$/i.exec(shown);
  if (!m || vault.profiles === undefined || vault.state === "locked") return undefined;
  const host = m[1]!.toLowerCase().replace(/^www\./, "");
  const site = vault.profiles(SITE_NS).find((name) => siteOrigins(vault as Vault, name).some((o) => {
    const h = o.replace(/^https?:\/\//, "").replace(/^\*\./, "").replace(/:\d+$/, "").toLowerCase();
    return h === host || h.endsWith(`.${host}`) || host.endsWith(`.${h}`);
  }));
  return site === undefined ? undefined : `{{secret:${site}.${m[2]!}}}`;
}

/** Resolves every placeholder in `text`; throws (resolving nothing for the caller) at the first one that cannot be. */
export function resolveText(text: string, deps: ResolveDeps): ResolvedText {
  const stripped = text.replace(PLACEHOLDER, "");
  const miss = LOOSE_START.exec(stripped);
  if (miss) {
    const from = stripped.slice(miss.index);
    const end = from.indexOf("}}");
    const shown = end >= 0 && end < 80 ? from.slice(0, end + 2) : `${from.slice(0, 40)}...`;
    const right = namedByHost(shown, deps.vault);
    if (right !== undefined) throw new SonbalError("bad_request", `a site is named by its stored name, not its address: write ${right} for "${shown}"; nothing was typed.`);
    throw new SonbalError("bad_request", `malformed secret placeholder "${shown}": write {{secret:<site>.<field>}} (two or three parts of letters, digits, _ or -, joined by dots, no spaces), e.g. {{secret:mysite.password}}`);
  }
  const parts: Part[] = [];
  let at = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index) });
    const ref = refOf(m[1]!);
    parts.push({ ref, value: valueOf(ref, deps) });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return new ResolvedText(parts);
}

function valueOf(ref: SecretRef, deps: ResolveDeps): string {
  const { vault, now } = deps;
  if (vault.state === "locked") throw new SonbalError("vault_locked", `The vault is locked: ${vault.lockedReason ?? "unknown reason"}`);
  const [connector, profile] = ref.kind === "site" ? [SITE_NS, ref.site!] : ref.id.split(".");
  const entry = vault.resolveField(connector!, profile, ref.field);
  if (!entry) {
    // "shop.com.password" reads as a connector's key: a stored site of that address is what was meant.
    const right = ref.kind === "connector" ? namedByHost(`{{secret:${ref.name}}}`, vault) : undefined;
    if (right !== undefined) throw new SonbalError("bad_request", `a site is named by its stored name, not its address: write ${right} for "{{secret:${ref.name}}}"; nothing was typed.`);
    throw new SonbalError("secret_not_found", `No stored value for ${ref.name}.`, {
      next_steps: [ref.kind === "site" ? `secret_request("site:${ref.site}")` : askKey(connector ?? "")],
      secret_ref: ref.kind === "site" ? { kind: "site", site: ref.site! } : { kind: "connector" },
    });
  }
  return ref.field === "totp" ? totpCode(parseTotp(entry.value), now).code : entry.value;
}

export interface OriginRule { checkOrigin: boolean; origins: string[]; pageEntry: boolean }

function matches(frameOrigin: string, allowed: string): boolean {
  let u: URL;
  try { u = new URL(frameOrigin); } catch { return false; }
  if (allowed.startsWith("*.")) {
    const base = allowed.slice(2).toLowerCase();
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && (host === base || host.endsWith(`.${base}`));
  }
  let want: string;
  try { want = new URL(allowed).origin; } catch { want = allowed; }
  return u.origin === want;
}

/**
 * May this secret be typed into a frame of this origin? With check_origin off the answer is yes, with a hint when the
 * entry names other origins. With it on, a site sign-in needs the frame's origin among its origins; a connector key
 * needs the user's page entry for that connector.
 */
export function originAllowed(frameOrigin: string, ref: SecretRef, o: OriginRule): { ok: true; hint?: string } | { ok: false; error: SonbalError } {
  const listed = o.origins.some((a) => matches(frameOrigin, a));
  if (ref.kind === "connector") {
    if (!o.checkOrigin || o.pageEntry) return { ok: true };
    const connector = ref.id.split(".")[0]!;
    return { ok: false, error: new SonbalError("origin_mismatch", `${ref.name} is not allowed on pages: the user has not allowed ${connector} keys to be typed into a page.`, {
      next_steps: [`allow it on the admin page (Services → ${connector} → let the browser type this key)`],
    }) };
  }
  if (listed) return { ok: true };
  if (!o.checkOrigin) return o.origins.length ? { ok: true, hint: `this entry is usually used on ${o.origins.join(", ")}` } : { ok: true };
  return { ok: false, error: new SonbalError("origin_mismatch", `${ref.name} is not allowed on ${frameOrigin}.`, {
    next_steps: [`add the origin on the admin page (Services → site sign-ins → ${ref.site})`],
  }) };
}
