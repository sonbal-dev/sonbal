// A read's beginning: the address and its site rule, who may read it, the 5-minute cache, and what the steps share.
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { SonbalError, type FailureExtra, type SessionInfo } from "../../core/types.js";
import { BLOCK_REST_MS, BlockRests, SELF_NETWORK, blockFailure, blockSkipDetail, pcNetwork, type Rest } from "../block-rest.js";
import { WEB_CACHE_TTL_S } from "../cache-entry.js";
import type { HtmlFrame } from "../convert/html-types.js";
import type { RawResponse } from "../fetch.js";
import { isPcSideAddress, isPcSideUrl as pcSide } from "../pc-address.js";
import { pcFetchNode } from "../pc-fetch.js";
import { PcRenderer, PcUnavailable, hubRenderers } from "../pc-renderer.js";
import { PLUGIN_PREFIX, PluginRenderer } from "../plugin-renderer.js";
import type { Renderer } from "../render-types.js";
import { CACHE_STEP, HUB_BROWSER_ADVICE, HUB_NO_BROWSER, PC_SIDE_REFUSAL, RENDER_VIAS, VIA_VALUES, bad, copy, hostOf, parseAddress, refuseAdminPage, type ReadArgs, type ReadOptions, type ReadResult, type Step } from "./base.js";
import { assembleResult, convertAnswer, type FinishOptions, type Got } from "./convert.js";

/** `hub`: this daemon is a hub (attached PCs render for it). */
function checkVia(via: string, render: ReadArgs["render"], hub: boolean, plugins: readonly string[]): void {
  if (via === "auto" || via === "direct") return;
  if (via === "pc" && !hub) {
    throw bad(`via "pc" renders on a PC attached to a hub, and this ${BRAND.product} is not a hub; use via "auto", "direct", "browser" or "local"`);
  }
  if (via === "server" && !hub) {
    throw bad(`via "server" reads in a hub's own browser, and this ${BRAND.product} is not a hub; use via "local" for this computer's dedicated browser`);
  }
  if (RENDER_VIAS.has(via) || via === "pc") {
    if (render === "never") throw bad(`via "${via}" reads in a browser, which render: "never" rules out; leave render out or use via "direct"`);
    return;
  }
  if (via.startsWith(PLUGIN_PREFIX)) {
    const id = via.slice(PLUGIN_PREFIX.length);
    if (!plugins.includes(id)) {
      throw bad(`no renderer plugin named "${id.slice(0, 40)}" is installed here${plugins.length ? ` (installed: ${plugins.join(", ")})` : ""}; the user installs one with \`${BRAND.cli} plugin add <folder>\``);
    }
    if (render === "never") throw bad(`via "${via}" renders, which render: "never" rules out; leave render out or use via "direct"`);
    return;
  }
  throw bad(`via must be one of ${VIA_VALUES} (got "${via.slice(0, 100)}")`);
}

/** `pcNode`: the PC that fetched it (a read fetched on a PC is kept per PC). */
const cacheKey = (u: URL, a: ReadArgs, pcNode?: string): string => [u.href, a.render, a.via, a.mode, a.images, ...(pcNode !== undefined ? [`pc:${pcNode}`] : [])].join("|");

/** The address checked, the site's rule applied, and who may read it: what every later step needs. Throws when it may not be read. */
export function openRead(core: Core, args: ReadArgs, session: SessionInfo, o: ReadOptions) {
  const startedAt = core.clock.now();
  /** The same moment in real time: the browser steps' deadlines are epoch ms on this clock (fake timers drive it in tests). */
  const startedReal = Date.now();
  const u = parseAddress(args.url);
  const attached = session.route === "attached";
  // A hub renders on attached PCs (an attached PC's session only exists on a hub).
  const hub = core.nodeJobs !== undefined || attached;
  if (attached && isPcSideAddress(u) && pcFetchNode(core, session) === undefined) throw bad(PC_SIDE_REFUSAL);
  refuseAdminPage(core, u.href, []);
  const pluginRenderers = core.plugins.renderers();
  checkVia(args.via, args.render, hub, pluginRenderers.map((r) => r.plugin.manifest.id));
  const use = core.config.get().web.browser.use;
  if (args.via === "local" && use === "extension") {
    throw bad('via "local" reads in the dedicated window, which web.browser.use: extension rules out; leave via out or use via "browser"');
  }

  const steps: Step[] = o.steps ?? [];
  const failWith = (e: SonbalError, extra: FailureExtra = {}): SonbalError => new SonbalError(e.cause, e.message, { ...e.extra, ...extra, steps });

  // The rule comes before the cache: its rewritten address is checked like the one asked for.
  const matched = core.webRules.match(u);
  const rule = matched?.rule;
  const target = matched?.url ?? u.href;
  if (matched) {
    steps.push({ step: "rule", via: matched.rule.id, ok: true, detail: target !== u.href ? `address rewritten to ${target}` : "site rule applied" });
    if (attached && pcSide(target) && pcFetchNode(core, session) === undefined) throw bad(`${PC_SIDE_REFUSAL} (the site rule ${matched.rule.id} points to ${new URL(target).hostname})`, steps);
    refuseAdminPage(core, target, steps);
  }

  // An attached session's PC fetches PC-side addresses (and, with via "pc", any address) itself, when it takes web.fetch.
  // Decided on the address after the site rule: a rewrite to a PC-side address is the PC's, never the hub's own.
  const fetchNode = attached && (pcSide(target) || args.via === "pc") ? pcFetchNode(core, session) : undefined;
  if (attached && pcSide(target) && fetchNode === undefined) throw bad(PC_SIDE_REFUSAL, steps);

  const host = hostOf(target);
  // The renderers this read may use, in order: on a hub the PCs and the hub's own browser (hubRenderers). web.browser.use
  // chooses between this daemon's own browsers (a PC applies its own setting); via "local" (on a hub also "server": the
  // hub's own browser) and via "pc" keep one kind.
  // Plugin renderers come after these (design 6.3 item 5): via "plugin:<id>" uses that one alone, and web.browser.use
  // does not choose among them.
  const allowed = (r: Renderer): boolean => (args.via.startsWith(PLUGIN_PREFIX) ? r.id === args.via
    : r instanceof PluginRenderer ? args.via === "auto" || args.via === "direct"
    : args.via === "local" ? r.id === "local" : args.via === "server" ? r.id === "local" || r.id === "extension" : args.via === "pc" ? r.id === "pc"
    : r.id === "pc" || (use === "extension" ? r.id === "extension" : use === "dedicated" ? r.id !== "extension" : true));
  // A read served by the session's PC renders only there: not on another PC (a sign-in PC) nor in the hub's browser,
  // which would load a PC-side address on the wrong network.
  const ownPcOnly = (r: Renderer): boolean => fetchNode === undefined || r instanceof PcUnavailable || (r instanceof PcRenderer && r.node.id === fetchNode);
  const renderers: Renderer[] = [...(hub ? hubRenderers(core, session, host) : core.renderers), ...pluginRenderers].filter(allowed).filter(ownPcOnly);
  // via "server" (or "local") on a hub names the hub's own browser: one that has none says so, with what gives it one.
  if (core.nodeJobs !== undefined && (args.via === "server" || args.via === "local") && !core.renderers.some((r) => r.id === "local") && !(args.via === "server" && core.extension.paired())) {
    throw new SonbalError("unreachable", HUB_NO_BROWSER, { setting: "web.browser.path", next_steps: [HUB_BROWSER_ADVICE], steps });
  }
  // While the user's own browser reads (an extension is paired and in use, or a PC whose own browser renders), any site
  // may be one the user is signed in to there: a members-only notice is looked for on every host, not only on the
  // recorded login hosts (design 4, 5.4 and section 7).
  const ownBrowser = (!attached && use !== "dedicated" && core.renderers.some((r) => r.id === "extension") && core.extension.paired())
    || renderers.some((r) => r instanceof PcRenderer && r.ownBrowser);

  const key = cacheKey(u, args, fetchNode);

  return { core, args, session, o, startedAt, startedReal, attached, steps, failWith, rule, target, fetchNode, host, renderers, ownBrowser, key };
}

export type ReadRun = ReturnType<typeof openRead>;

/** The answer of the same read in the last 5 minutes, when this session may have it. */
export async function cachedRead(run: ReadRun): Promise<ReadResult | undefined> {
  const { core, args, session, attached, fetchNode, host, key } = run;
  if (!args.fresh && !args.save_original) {
    const hit = core.webCache.get(key);
    // A result that came from a PC-side address (here, on the hub) is never handed to an attached PC's session. Under
    // network.private_addresses: deny, a result read through a private address is not served either (a switch or a
    // lock takes effect at once, not after 5 minutes): its hosts are checked again, and the read goes to the network.
    // A rendered page reaches an attached PC's session only when its own PC rendered it, or the PC that recorded the
    // site's sign-in (where its read goes first): never one of this daemon's own browser (its scripts ran on this
    // machine's network) nor another PC's (that PC's sign-ins and network). Under deny only a page rendered through the
    // egress filter is served: the hosts list misses the browser's own redirects and subresources, so it cannot be
    // checked again.
    const denied = core.config.get().network.private_addresses === "deny";
    const by = hit?.renderedBy;
    const ownRender = by !== undefined && by !== "self"
      && (by === `pc:${session.node}` || core.loginHosts.whereOf(host) === `node:${by.slice("pc:".length)}`);
    const usable = hit && !(attached && ((hit.pcSide && fetchNode === undefined) || (hit.rendered && !ownRender)))
      && !(denied && hit.rendered && !hit.filtered)
      && !(denied && (hit.pcSide || (await Promise.all(hit.hosts.map((h) => core.isPrivateHost(h)))).some(Boolean)));
    if (hit && usable) {
      const r = copy(hit.result);
      return { ...r, steps: [{ ...CACHE_STEP }, ...r.steps], cached: true };
    }
  }
  return undefined;
}

/** What the reading steps share: the rests of networks a site blocked, the conversion and the finished answer. Throws when every way in rests. */
export function readTools(run: ReadRun) {
  const { core, args, o, steps, rule, target, fetchNode, host, renderers, ownBrowser, key } = run;

  // A site that blocked this network (ruling R3): nothing is requested there until the rest ends, by any via and with
  // fresh: true too (a cache hit above is still served). The network is the session's PC's when its PC fetches the read.
  const rests = BlockRests.of(core);
  const directNet = fetchNode !== undefined ? pcNetwork(fetchNode) : SELF_NETWORK;
  // Fetched on the PC, the redirects were followed there, on its own network: only the hub's admin page is refused.
  const fetchVia = fetchNode !== undefined ? "pc" : "direct";
  const timeZone = core.config.get().timezone;
  const restFailure = (rest: Rest, httpStatus?: number, resting = true, pcHolds = false): SonbalError => {
    const b = blockFailure(rest, timeZone, resting, pcHolds);
    return new SonbalError("rate_limited", b.message, { retry_in_s: b.retry_in_s, next_steps: b.next_steps, steps, ...(httpStatus !== undefined ? { http_status: httpStatus } : {}) });
  };
  /** The rest's refusals, which pass a fetch's error handling as they are (their step is pushed already). */
  const restRefusals = new WeakSet<SonbalError>();
  /** Fails the read at once when this network rests on `h`: its step says so, and no request is sent. */
  const restCheck = (h: string): void => {
    const rest = h === "" ? undefined : rests.active(directNet, h);
    if (!rest) return;
    steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(rest.leftMs) });
    const e = restFailure(rest);
    restRefusals.add(e);
    throw e;
  };
  /** The network a renderer reads from: an attached PC's own, else this daemon's. */
  const netOf = (r: Renderer): string => (r instanceof PcRenderer ? pcNetwork(r.node.id)
    : r instanceof PluginRenderer && r.plugin.manifest.network === "remote" ? r.id : SELF_NETWORK);
  // The direct fetch's network rests on the host: the read fails at once, unless a renderer on another network (an
  // attached PC whose own network does not rest) may read the page; then only the direct fetch and the renderers on
  // the resting network are skipped.
  const directRest = rests.active(directNet, host);
  if (directRest) {
    steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(directRest.leftMs) });
    const mayRenderHere = args.render !== "never" && args.via !== "direct" && rule?.render !== "never";
    const elsewhere = mayRenderHere && renderers.some((r) => !(r instanceof PcUnavailable) && netOf(r) !== directNet && rests.active(netOf(r), host) === undefined);
    if (!elsewhere) throw restFailure(directRest);
  }
  /** Starts the rest after a block answer and returns the read's failure: the answer itself is never content. */
  const blockedBy = async (network: string, h: string, why: string, retryAfterS?: number, httpStatus?: number): Promise<SonbalError> => {
    const { rest, saved, resting } = rests.start(network, h, why, retryAfterS);
    await saved;
    return restFailure(rest, httpStatus, resting);
  };
  /** A PC refused a job because its own network rests on the host: the same rest is kept here for that PC's network. */
  const mirrored = async (network: string, h: string, e: SonbalError): Promise<{ rest: Rest; resting: boolean; pcHolds: true }> => {
    const { rest, saved, resting } = rests.mirror(network, e.extra.block_rest!.host ?? h, e.extra.block_rest!.why, e.extra.retry_in_s ?? BLOCK_REST_MS / 1000);
    await saved;
    return { rest, resting, pcHolds: true };
  };

  /** Sniffs and converts one answer (direct or rendered); `early` is a result that ends the read (an unconvertible file kept for saving). */
  const convertRaw = (raw: RawResponse, via: string, fetchedAt: number, canRefresh: boolean, rendered: boolean, frames?: HtmlFrame[]): ReturnType<typeof convertAnswer> =>
    convertAnswer({
      core, args, rule, steps, ...(o.onProgress ? { onProgress: o.onProgress } : {}),
      // A signed-in site (a rule with login: true, or a domain a browser_open window recorded), by the address asked
      // for or the one the answer came from (a redirect to a sign-in host); every site while the user's own browser reads.
      loginHost: (r) => ownBrowser || rule?.login === true || core.loginHosts.has(hostOf(target)) || core.loginHosts.has(hostOf(r.finalUrl)),
    }, raw, via, fetchedAt, canRefresh, rendered, frames);

  /** Puts the result together, caches it when it may be, and returns it. */
  const finish = (g: Got, lead: string[] = [], o2: FinishOptions = {}): ReadResult => {
    const { body } = g;
    const result = assembleResult(args, steps, g, lead, o2);
    if (body.cacheable && o2.cacheable !== false) {
      const hosts = [...new Set(g.visited.map(hostOf).filter((h) => h !== ""))];
      core.webCache.set(key, {
        result: copy(result), pcSide: g.visited.some(pcSide), hosts,
        ...(g.rendered ? { rendered: true, filtered: g.filtered === true, renderedBy: g.renderedBy ?? "self" } : {}),
      }, WEB_CACHE_TTL_S);
    }
    return g.original ? { ...result, original: g.original } : result;
  };

  return { rests, directNet, fetchVia, restFailure, restRefusals, restCheck, netOf, directRest, blockedBy, mirrored, convertRaw, finish };
}

export type ReadTools = ReturnType<typeof readTools>;
