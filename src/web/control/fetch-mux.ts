// One Fetch owner per tab (B2, P8): a tab's root session is shared by Sonbal and every client of the session (one
// chrome.debugger session per tab; the pipe multiplexes too), and a second Fetch.enable on it replaces the first one's
// patterns. So nothing enables Fetch on a tab root directly: Sonbal's own patterns (the PDF stop, the pipe's admin block)
// are registered here by owner, a client's Fetch.enable and Fetch.disable on a tab root are merged here instead of being
// sent, and the browser always holds the union. A paused request goes to one owner only: Sonbal's owners first (in the
// order they registered), each may answer it or pass it on; then the client whose pattern matched (in the order they
// enabled). A request nobody takes is continued, so no request is ever left paused.
//
// Child sessions (OOPIF, workers) have a Fetch domain of their own that Sonbal never uses: they are not touched here.

/** A Fetch.enable pattern as CDP has it. */
export interface FetchPattern {
  /** Wildcards: `*` any run of characters, `?` one, a backslash escapes the next. Absent: `*`. */
  urlPattern?: string;
  resourceType?: string;
  /** Absent: Request. */
  requestStage?: "Request" | "Response";
}

/** A paused request as an owner's `onPaused` sees it. */
export interface PausedRequest {
  tabId: number;
  requestId: string;
  url: string;
  resourceType?: string;
  frameId?: string;
  stage: "Request" | "Response";
  /** The response's status (response stage only). */
  status?: number;
  /** The response's headers (response stage only). */
  headers?: { name: string; value: string }[];
  /** The event's params as the browser sent them. */
  params: Record<string, unknown>;
}

/**
 * What a Sonbal owner does with a paused request: `pass` hands it on (to the next owner, a client, or a plain continue);
 * otherwise the Fetch command to answer it with (`requestId` is added), such as Fetch.failRequest {errorReason}.
 */
export type PausedVerdict = "pass" | { method: string; params?: Record<string, unknown> };

/** A Sonbal owner of Fetch patterns on a tab (the PDF stop, the admin block). */
export interface FetchOwner {
  patterns: FetchPattern[];
  /** Called once per paused request that one of `patterns` matched, synchronously. A throw counts as `pass`. */
  onPaused(p: PausedRequest): PausedVerdict;
}

/** The Fetch commands that answer a paused request (or an auth challenge). */
const ANSWERS: ReadonlySet<string> = new Set(["Fetch.continueRequest", "Fetch.failRequest", "Fetch.fulfillRequest", "Fetch.continueResponse", "Fetch.continueWithAuth"]);

type Params = Record<string, unknown>;
const isObj = (v: unknown): v is Params => typeof v === "object" && v !== null && !Array.isArray(v);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A pattern with its defaults written out (so equal patterns compare equal). */
function normalize(p: FetchPattern): FetchPattern {
  return { urlPattern: p.urlPattern ?? "*", ...(p.resourceType !== undefined ? { resourceType: p.resourceType } : {}), requestStage: p.requestStage ?? "Request" };
}

const globs = new Map<string, RegExp>();
/** CDP's URL wildcard (`*`, `?`, backslash escapes) as a regular expression over the whole URL. */
function globOf(pattern: string): RegExp {
  let re = globs.get(pattern);
  if (re) return re;
  let src = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) src += pattern[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    else if (ch === "*") src += "[\\s\\S]*";
    else if (ch === "?") src += "[\\s\\S]";
    else src += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  re = new RegExp(`^${src}$`);
  if (globs.size > 256) globs.clear();
  globs.set(pattern, re);
  return re;
}

/** Whether a CDP urlPattern matches a URL. */
export function urlPatternMatches(pattern: string, url: string): boolean { return globOf(pattern).test(url); }

/** Whether a pattern matches a request at a stage (its URL, its resource type when it names one, and its stage). */
export function patternMatches(p: FetchPattern, r: { url: string; resourceType?: string; stage: "Request" | "Response" }): boolean {
  if ((p.requestStage ?? "Request") !== r.stage) return false;
  if (p.resourceType !== undefined && p.resourceType !== r.resourceType) return false;
  return urlPatternMatches(p.urlPattern ?? "*", r.url);
}

/** Whether any of the patterns matches the request, at any stage (an auth challenge comes before either). */
const anyStage = (ps: FetchPattern[], url: string, resourceType: string | undefined): boolean =>
  ps.some((p) => (p.resourceType === undefined || p.resourceType === resourceType) && urlPatternMatches(p.urlPattern ?? "*", url));

interface ClientReg { patterns: FetchPattern[]; auth: boolean }
interface TabFetch {
  /** Sonbal's owners by name, in the order they registered. */
  sonbal: Map<string, { owner: FetchOwner; patterns: FetchPattern[] }>;
  /** The clients' registrations by client id, in the order they enabled. */
  clients: Map<string, ClientReg>;
  /** The paused requests (and auth challenges, `auth:<id>`) handed to a client and not answered yet: requestId → client. */
  held: Map<string, string>;
  /** Requests a client continued with interceptResponse: their response pause is that client's. */
  wantsResponse: Map<string, string>;
  /** What the browser was last told, as a key (undefined: not known, e.g. after the tab was attached again). */
  sent: string | undefined;
  /** The tab's Fetch commands of the union, one at a time. */
  chain: Promise<void>;
}

/** What the browser holds for an empty union. */
const NOTHING = "null";

/** One Fetch owner for each tab of a control session. */
export class FetchMux {
  private readonly tabs = new Map<number, TabFetch>();

  /** `send`: a command to the tab's root session, straight to the backend (it never passes the session's stages again). */
  constructor(private readonly o: { send(tabId: number, method: string, params: Params): Promise<unknown>; warn(m: string): void }) {}

  private tab(tabId: number): TabFetch {
    let t = this.tabs.get(tabId);
    if (!t) {
      t = { sonbal: new Map(), clients: new Map(), held: new Map(), wantsResponse: new Map(), sent: NOTHING, chain: Promise.resolve() };
      this.tabs.set(tabId, t);
    }
    return t;
  }

  /**
   * Registers Sonbal's owner `name` on the tab (a later registration of the same name replaces it) and turns its patterns
   * on in the browser before it resolves. The function it gives back removes exactly this registration and turns its
   * patterns off again (the others' stay on).
   */
  async register(tabId: number, name: string, owner: FetchOwner): Promise<() => Promise<void>> {
    const t = this.tab(tabId);
    const entry = { owner, patterns: owner.patterns.map(normalize) };
    t.sonbal.delete(name);
    t.sonbal.set(name, entry);
    try {
      await this.apply(tabId);
    } catch (e) {
      if (t.sonbal.get(name) === entry) t.sonbal.delete(name);
      throw e;
    }
    return async () => {
      const now = this.tabs.get(tabId);
      if (now !== t || t.sonbal.get(name) !== entry) return;
      t.sonbal.delete(name);
      await this.apply(tabId);
    };
  }

  /**
   * A client's Fetch.enable or Fetch.disable on the tab's root (after the session's stages): its patterns join or leave
   * the union, and the browser gets the union. Answered as the browser answers that; a refused enable leaves the client's
   * earlier patterns as they were.
   */
  async clientCommand(tabId: number, clientId: string, method: string, params: Params): Promise<unknown> {
    const t = this.tab(tabId);
    const before = t.clients.get(clientId);
    let reg: ClientReg | undefined;
    if (method === "Fetch.enable") {
      // CDP: no patterns given intercepts every request at the request stage.
      const given = Array.isArray(params.patterns) ? params.patterns.filter(isObj) as FetchPattern[] : [{ urlPattern: "*" }];
      reg = { patterns: given.map(normalize), auth: params.handleAuthRequests === true };
      // Re-added at the end: the order of the clients is the order they last enabled.
      t.clients.delete(clientId);
      t.clients.set(clientId, reg);
    } else {
      t.clients.delete(clientId);
    }
    try {
      await this.apply(tabId);
    } catch (e) {
      if (t.clients.get(clientId) === reg) {
        if (before) t.clients.set(clientId, before); else t.clients.delete(clientId);
      }
      throw e;
    }
    // A disabled client holds no paused request any more, and wants no response pause.
    if (method === "Fetch.disable") this.letGo(tabId, t, clientId);
    return {};
  }

  /** A command a client sent on a tab root (it passed the stages): an answer to a paused request it held is noted. */
  answered(tabId: number, clientId: string, method: string, params: Params): void {
    if (!ANSWERS.has(method)) return;
    const t = this.tabs.get(tabId);
    const id = params.requestId;
    if (!t || typeof id !== "string") return;
    const key = method === "Fetch.continueWithAuth" ? `auth:${id}` : id;
    if (t.held.get(key) === clientId) t.held.delete(key);
    if (method === "Fetch.continueRequest" && params.interceptResponse === true) t.wantsResponse.set(id, clientId);
  }

  /**
   * A CDP event of an owned tab, before any client hears it: a paused request (or an auth challenge) on the tab's root is
   * given to its owner here, and `deliverTo` then shows it to that client only.
   */
  onEvent(tabId: number, sessionId: string | undefined, method: string, params: Params): void {
    if (sessionId !== undefined) return;
    const t = this.tabs.get(tabId);
    if (!t) return;
    if (method === "Fetch.requestPaused") this.paused(tabId, t, params);
    else if (method === "Fetch.authRequired") this.authRequired(tabId, t, params);
  }

  /**
   * Whether a client hears an event: a Fetch.requestPaused or Fetch.authRequired on a tab root only when it was given to
   * that client. A tab whose Fetch nobody registered here shows every event to every client, as before.
   */
  deliverTo(clientId: string, tabId: number, sessionId: string | undefined, method: string, params: Params): boolean {
    if (sessionId !== undefined || (method !== "Fetch.requestPaused" && method !== "Fetch.authRequired")) return true;
    const t = this.tabs.get(tabId);
    if (!t) return true;
    const id = params.requestId;
    if (typeof id !== "string") return false;
    return t.held.get(method === "Fetch.authRequired" ? `auth:${id}` : id) === clientId;
  }

  /** A client went away: its patterns leave every tab's union, and the requests it held are continued. */
  clientGone(clientId: string): void {
    for (const [tabId, t] of this.tabs) {
      if (!t.clients.delete(clientId)) { this.letGo(tabId, t, clientId); continue; }
      void this.apply(tabId)
        .catch((e: unknown) => this.o.warn(`taking a gone client's Fetch patterns off tab ${tabId} failed: ${errorText(e)}`))
        .then(() => this.letGo(tabId, t, clientId));
    }
  }

  /** The debugger let go of the tab: the browser holds no Fetch state for it any more. */
  detached(tabId: number): void {
    const t = this.tabs.get(tabId);
    if (!t) return;
    t.sent = NOTHING;
    t.held.clear();
    t.wantsResponse.clear();
  }

  /** The tab was attached (and armed) again: what the browser holds is not known, so the union is sent again. */
  reattached(tabId: number): void {
    const t = this.tabs.get(tabId);
    if (!t) return;
    t.sent = undefined;
    void this.apply(tabId).catch((e: unknown) => this.o.warn(`turning the Fetch patterns on again in tab ${tabId} failed: ${errorText(e)}`));
  }

  /**
   * The tab left the session. `attached`: it stays attached (another session took it), so Fetch is turned off in it,
   * since nobody here answers its paused requests any more. The patterns registered for it go.
   */
  forget(tabId: number, o: { attached?: boolean } = {}): void {
    const t = this.tabs.get(tabId);
    if (!t) return;
    this.tabs.delete(tabId);
    if (!o.attached || t.sent === NOTHING) return;
    const off = (): Promise<unknown> => this.o.send(tabId, "Fetch.disable", {});
    void t.chain.then(off).catch((e: unknown) => this.o.warn(`turning Fetch off in tab ${tabId} failed: ${errorText(e)}`));
  }

  /** Every tab is forgotten (the session ended); `attached`: the tabs stay attached, so Fetch is turned off in each. */
  dispose(o: { attached?: boolean } = {}): void {
    for (const tabId of [...this.tabs.keys()]) this.forget(tabId, o);
  }

  /**
   * The client holds nothing in the tab any more: the requests it held and did not answer are continued (an auth challenge
   * gets the browser's default), unless Fetch is off in the tab now (the browser let them go itself). Call it after the
   * union without the client's patterns went out, so a continued request is not paused for the client again.
   */
  private letGo(tabId: number, t: TabFetch, clientId: string): void {
    for (const [k, c] of [...t.wantsResponse]) if (c === clientId) t.wantsResponse.delete(k);
    const held = [...t.held].filter(([, c]) => c === clientId).map(([k]) => k);
    for (const k of held) t.held.delete(k);
    if (held.length === 0 || t.sent === NOTHING || this.tabs.get(tabId) !== t) return;
    for (const k of held) {
      if (k.startsWith("auth:")) this.answer(tabId, "Fetch.continueWithAuth", { requestId: k.slice(5), authChallengeResponse: { response: "Default" } });
      else this.answer(tabId, "Fetch.continueRequest", { requestId: k });
    }
  }

  /** The union of the tab's patterns as Fetch.enable params, or undefined when nothing is wanted. */
  private union(t: TabFetch): Params | undefined {
    const seen = new Set<string>();
    const patterns: FetchPattern[] = [];
    const add = (p: FetchPattern): void => { const k = JSON.stringify(p); if (!seen.has(k)) { seen.add(k); patterns.push(p); } };
    for (const { patterns: ps } of t.sonbal.values()) ps.forEach(add);
    let auth = false;
    for (const c of t.clients.values()) { c.patterns.forEach(add); auth ||= c.auth; }
    if (patterns.length === 0 && !auth) return undefined;
    return { patterns, ...(auth ? { handleAuthRequests: true } : {}) };
  }

  /** Sends the tab's union to the browser (after the tab's earlier Fetch commands), unless the browser holds it already. */
  private apply(tabId: number): Promise<void> {
    const t = this.tab(tabId);
    const run = async (): Promise<void> => {
      if (this.tabs.get(tabId) !== t) return;
      const want = this.union(t);
      const key = want ? JSON.stringify(want) : NOTHING;
      if (key === t.sent) return;
      // Unknown until the browser answers: a failure leaves it unknown, so the next change sends it again.
      t.sent = undefined;
      if (want) await this.o.send(tabId, "Fetch.enable", want);
      else await this.o.send(tabId, "Fetch.disable", {});
      t.sent = key;
    };
    const p = t.chain.then(run);
    t.chain = p.catch(() => {});
    return p;
  }

  private answer(tabId: number, method: string, params: Params): void {
    void this.o.send(tabId, method, params).catch((e: unknown) => this.o.warn(`answering a paused request in tab ${tabId} (${method}) failed: ${errorText(e)}`));
  }

  private paused(tabId: number, t: TabFetch, params: Params): void {
    const requestId = params.requestId;
    if (typeof requestId !== "string") return;
    const request = isObj(params.request) ? params.request : {};
    const response = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    const p: PausedRequest = {
      tabId, requestId, url: typeof request.url === "string" ? request.url : "",
      ...(typeof params.resourceType === "string" ? { resourceType: params.resourceType } : {}),
      ...(typeof params.frameId === "string" ? { frameId: params.frameId } : {}),
      stage: response ? "Response" : "Request",
      ...(typeof params.responseStatusCode === "number" ? { status: params.responseStatusCode } : {}),
      ...(Array.isArray(params.responseHeaders) ? { headers: params.responseHeaders.filter(isObj).map((h) => ({ name: String(h.name), value: String(h.value) })) } : {}),
      params,
    };
    t.held.delete(requestId);
    for (const [name, { owner, patterns }] of t.sonbal) {
      if (!patterns.some((x) => patternMatches(x, p))) continue;
      let v: PausedVerdict;
      try { v = owner.onPaused(p); } catch (e) { this.o.warn(`the Fetch owner ${name} of tab ${tabId} failed: ${errorText(e)}`); v = "pass"; }
      if (v !== "pass") { this.answer(tabId, v.method, { requestId, ...(v.params ?? {}) }); return; }
    }
    let client: string | undefined;
    if (p.stage === "Response") {
      const asked = t.wantsResponse.get(requestId);
      t.wantsResponse.delete(requestId);
      if (asked !== undefined && t.clients.has(asked)) client = asked;
    }
    client ??= [...t.clients].find(([, c]) => c.patterns.some((x) => patternMatches(x, p)))?.[0];
    if (client !== undefined) { t.held.set(requestId, client); return; }
    this.answer(tabId, "Fetch.continueRequest", { requestId });
  }

  private authRequired(tabId: number, t: TabFetch, params: Params): void {
    const requestId = params.requestId;
    if (typeof requestId !== "string") return;
    const request = isObj(params.request) ? params.request : {};
    const url = typeof request.url === "string" ? request.url : "";
    const type = typeof params.resourceType === "string" ? params.resourceType : undefined;
    const askers = [...t.clients].filter(([, c]) => c.auth);
    const client = (askers.find(([, c]) => anyStage(c.patterns, url, type)) ?? askers[0])?.[0];
    if (client !== undefined) { t.held.set(`auth:${requestId}`, client); return; }
    this.answer(tabId, "Fetch.continueWithAuth", { requestId, authChallengeResponse: { response: "Default" } });
  }
}
