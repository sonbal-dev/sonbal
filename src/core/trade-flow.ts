// The trade path of the request pipeline (design 6.7), split out of pipeline.ts: after prepare, a trade is described,
// hashed and held as an approval; only an approving decision sends it, once, as prepared (refreshed only in its
// volatile params): no cache, no retry, no resend. The pipeline's shared steps come in through `host`.
import { createHash } from "node:crypto";
import { BRAND } from "../brand.js";
import type { ConnectorContext } from "../connectors/api.js";
import type { LoadedConnector } from "../connectors/registry.js";
import { requestHash, type Approval } from "./approvals.js";
import { type AuditApproval } from "./audit.js";
import { privateBlocked } from "./http.js";
import { unbracket } from "./netaddr.js";
import type { Core } from "./index.js";
import { checkPolicy } from "./policy.js";
import { stamp } from "./time.js";
import { describeTrade, detailsLine, type TradeDescription } from "./trade-describe.js";
import { SonbalError, type CallerRequest, type ElicitAnswer, type Envelope, type PreparedRequest, type SessionInfo } from "./types.js";
import { deepFreeze, Done, maskedFieldsOf, redactDeep } from "./flow-parts.js";
import type { CallOptions, Flow, Pipeline } from "./pipeline.js";
import { errorText } from "./util.js";

/** How long a notify job to a PC waits for its answer. */
const NOTIFY_JOB_DEADLINE_MS = 10_000;
const FALLBACK_LOOKUP = "check open orders in the exchange app before sending again";

/** The trade path of the pipeline: describe, hash, hold for approval, decide, send once. */
export class TradeFlow {
  constructor(private readonly core: Core, private readonly host: Pipeline) {}

  /**
   * A prepared trade: described, hashed and held as an approval whose run sends this very request once. The decision
   * step then settles it or the wait runs out; the answer is the sent result, or needs_approval with the approval.
   */
  async trade(c: LoadedConnector, f: Flow, req: CallerRequest, given: PreparedRequest, ctx: ConnectorContext, approvalId: string): Promise<Envelope> {
    const { approvals, redactor, log, clock, registry } = this.core;
    const id = c.def.id;
    // Renewing params after approval is for built-in code only: a user definition cannot widen what an approval covers.
    if (!registry.hasBuiltinCode(id) && ((given.volatileParams?.length ?? 0) > 0 || c.module.refresh !== undefined)) {
      throw new SonbalError("plugin_error", `${id} is not built-in code, so it cannot renew request params after approval (refresh, volatileParams); nothing was sent.`);
    }
    // What is approved is a frozen copy: neither the connector (which still holds its own object) nor anything else can
    // change it between the approval and the send.
    let prepared: PreparedRequest;
    try { prepared = deepFreeze(structuredClone(given)); } catch (e) {
      throw new SonbalError("plugin_error", `The ${id} connector prepared a request that cannot be copied for approval (${errorText(e)}); nothing was sent.`);
    }
    this.host.describe(f, prepared);
    const { broker } = this.core;
    const description = await describeTrade(c.module, req, prepared, ctx, (s) => redactor.redact(s), (m) => log.warn(m), {
      view: (v) => broker.references(v), hasSecret: (v) => broker.hasTokens(v),
      masked: maskedFieldsOf(c), accountValues: Object.values(ctx.account),
    });
    const hash = this.hashOf(prepared);
    const run = (): Promise<Envelope> => {
      // The run is its own audited call with its own context: it may start long after the tool call answered, so
      // nothing of the caller's (its abort signal) can stop it half way.
      const { signal: _gone, ...o } = f.o;
      const { result: _r, bodies: _b, ...rest } = f;
      const rf: Flow = { ...rest, o };
      const a = approvals.get(approvalId);
      rf.approval = a ? this.auditApproval(a, false) : { id: approvalId };
      const runCtx = this.host.context(id, req.account, o, approvalId);
      // The approval keeps this answer for approval_result: stored redacted, like the audit record.
      return this.host.guard(rf, () => this.sendTrade(c, rf, prepared, runCtx, hash, approvalId))
        .then((env) => redactDeep(env, (s) => redactor.redact(s)) as Envelope);
    };
    // Never ask for an approval that cannot be sent: the same private-address guard every send goes through.
    const host = unbracket(new URL(prepared.origin).hostname);
    if (await this.core.isPrivateHost(host)) throw privateBlocked(host, "Nothing was sent, and nothing is pending approval.");
    this.host.restCheck(f, c.def.id, prepared);   // nor one to a host that blocked this network
    const expiryS = f.trade?.expiry_s ?? this.core.tradeSettings.get().expiry_s;
    const a = approvals.create({
      id: approvalId, expires: clock.now() + expiryS * 1000, connector: c.def.id, tool: f.o.tool,
      session: { client: f.o.session.client, route: f.o.session.route }, description, hash,
    }, run);
    f.approval = this.auditApproval(a, true);
    return this.answer(await this.decision(a, description, f), f);
  }

  /**
   * A trade that is not an HTTP request: an external MCP server's tool marked effect: trade (design 7 section 5.4).
   * It goes through the same approval as an order (auto limits, the in-chat question, the admin page's queue); once
   * approved, `run` runs once and its answer is kept for approval_result. The description lists the arguments, masked.
   */
  async approveToolTrade(o: {
    connector: string; tool: string; args: Record<string, unknown>; session: SessionInfo;
    progress?: CallOptions["progress"]; signal?: AbortSignal; run: (approvalId: string) => Promise<Envelope>;
  }): Promise<Envelope> {
    const { approvals, clock, redactor } = this.core;
    const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
      : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
    const kind = (["order", "cancel", "transfer", "withdraw"] as const).find((k) => o.tool.toLowerCase().includes(k)) ?? "other";
    const description: TradeDescription = {
      kind, summary: `${o.tool} on ${o.connector}`,
      details: Object.keys(o.args).sort().map((k) => ({ name: k, value: redactor.redact(typeof o.args[k] === "string" ? o.args[k] as string : JSON.stringify(o.args[k])) })),
    };
    const hash = createHash("sha256").update(JSON.stringify(canon({ connector: o.connector, tool: o.tool, args: o.args }))).digest("hex");
    const f: Flow = {
      o: { tool: o.tool, session: o.session, mode: "send", ...(o.progress ? { progress: o.progress } : {}), ...(o.signal ? { signal: o.signal } : {}) },
      connector: o.connector, method: "MCP",
    };
    let approvalId = "";
    const run = (): Promise<Envelope> => o.run(approvalId).then((env) => redactDeep(env, (s) => redactor.redact(s)) as Envelope);
    const a = approvals.create({
      expires: clock.now() + this.core.tradeSettings.get().expiry_s * 1000, connector: o.connector, tool: o.tool,
      session: { client: o.session.client, route: o.session.route }, description, hash,
    }, run);
    approvalId = a.id;
    try {
      return this.answer(await this.decision(a, description, f), f);
    } catch (e) {
      if (e instanceof Done) return e.env;
      throw e;
    }
  }

  /**
   * The decision step (design 6.7 steps 2 to 4): auto approval within the user's limits; else a person decides, first
   * in the chat when the session can ask there (a local or remote client that declared elicitation), then in the admin
   * page's queue with a desktop notice. One budget, approvalWaitMs, covers the question and the wait together.
   */
  private async decision(a: Approval, d: TradeDescription, f: Flow): Promise<Approval> {
    const { approvals, tradeSettings, log, clock, approvalWaitMs } = this.core;
    let auto: Awaited<ReturnType<typeof tradeSettings.tryConsumeAuto>>;
    try {
      auto = await tradeSettings.tryConsumeAuto(d);
    } catch (e) {
      // The settings became unreadable since step 1: never fall back to a default; this approval ends unsent.
      await approvals.decide(a.id, "reject", "auto", "trade approval settings could not be read; nothing was sent").catch(() => undefined);
      const now = approvals.get(a.id);
      if (now) f.approval = this.auditApproval(now, true);
      throw e;
    }
    if (auto.auto) {
      return approvals.decide(a.id, "approve", "auto", auto.estimated ? "within the auto-approval limit (estimated amount)" : "within the auto-approval limit");
    }
    log.info(`approval ${a.id} (${a.connector}): waiting for a person: ${auto.reason}`);
    const deadline = clock.now() + approvalWaitMs;
    const left = (): number => Math.max(0, deadline - clock.now());
    const session = f.o.session;
    const stopProgress = this.reportProgress(a, f.o.progress);
    try {
      // Local and remote sessions may ask in the chat (design 2 decision 20); admin and CLI sessions never do.
      // The owner can keep remote apps out of it (trade setting chat_approval); read now, so a change applies to the next question.
      const remoteChatAllowed = tradeSettings.get().chat_approval === "any_session";
      // An attached session is the owner's own PC (the PC was paired with the hub by the owner), so it is asked like a
      // local one even under local_only: that setting exists to keep remote apps such as claude.ai from approving.
      const elicit = session.route === "local" || session.route === "attached" || (session.route === "remote" && remoteChatAllowed) ? session.elicit : undefined;
      if (elicit !== undefined && approvalWaitMs > 0) {
        // The question ends when the call's budget does, or when the approval expires, whichever comes first.
        const answer = await this.askInChat(elicit, a, Math.max(0, Math.min(left(), a.expires - clock.now())), f.o.signal);
        if (answer !== "unavailable") {
          try {
            return await approvals.decide(a.id, answer, "chat", answer === "approve" ? "approved in the chat" : "rejected in the chat");
          } catch (e) {
            if (!(e instanceof SonbalError)) throw e;
            // Decided in the admin page meanwhile, or expired: that state stands; the chat answer changes nothing.
            log.info(`approval ${a.id}: the chat answer (${answer}) was not used: ${e.message}`);
            if (approvals.get(a.id)?.status !== "pending") return await approvals.waitFor(a.id, left(), f.o.signal);
          }
        }
      }
      await this.queue(a, session, f.o.signal);
      return await approvals.waitFor(a.id, left(), f.o.signal);
    } finally {
      stopProgress();
    }
  }

  /**
   * While a person decides: a progress report at once and then every approvalProgressMs (real time, like the chat
   * question), refreshing its seconds left. The tracker behind `progress` is the only sender: it sends the first report
   * and repeats the last one itself. Returns the function that stops it. A failing report changes
   * nothing.
   */
  private reportProgress(a: Approval, progress: CallOptions["progress"]): () => void {
    const { approvalWaitMs, log } = this.core;
    const every = this.core.approvalProgressMs;
    if (progress === undefined || approvalWaitMs <= 0 || !(every > 0)) return () => {};
    const started = Date.now();
    let last = -1;
    let first = true;
    const report = (): void => {
      const waited = Date.now() - started;
      last = Math.max(last + 1, waited);
      const leftS = Math.max(0, Math.ceil((approvalWaitMs - waited) / 1000));
      try {
        progress({
          progress: last, total: approvalWaitMs, refresh: !first,
          message: `Waiting for the user to approve or reject ${a.id}: ${a.description.summary}. This call answers within ${leftS} s; the approval stays open until it expires.`,
        });
      } catch (e) {
        log.info(`approval ${a.id}: a progress report failed: ${errorText(e)}`);
      }
    };
    report();
    first = false;
    const timer = setInterval(report, every);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Asks in the chat, withdrawn when `budgetMs` runs out or the caller gives up. Anything but an explicit approve or
   * reject (cancel, an error, a timeout, an unknown value) is unavailable, so the admin queue takes over.
   */
  private async askInChat(elicit: NonNullable<SessionInfo["elicit"]>, a: Approval, budgetMs: number, caller?: AbortSignal): Promise<ElicitAnswer> {
    const { config, log } = this.core;
    const ctl = new AbortController();
    const withdraw = (): void => ctl.abort();
    if (caller?.aborted) return "unavailable";
    caller?.addEventListener("abort", withdraw, { once: true });
    // A real timer: the person answers in real time (the daemon's clock is the system clock).
    const timer = setTimeout(withdraw, budgetMs);
    try {
      const expires = stamp(a.expires, config.get().timezone).local;
      const details = detailsLine(a.description.details);
      const also = details ? ` Also sent: ${details}.` : "";
      const answer: unknown = await elicit(`Approve this trade? ${a.description.summary} (expires ${expires}).${also} It is sent once, as shown.`, ctl.signal);
      // A question already withdrawn (budget spent, caller gone) has no answer, whatever arrives late.
      if (ctl.signal.aborted) return "unavailable";
      return answer === "approve" || answer === "reject" ? answer : "unavailable";
    } catch (e) {
      log.info(`approval ${a.id}: the chat question failed: ${errorText(e)}`);
      return "unavailable";
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener("abort", withdraw);
    }
  }

  /**
   * The admin-page queue (design 6.7 step 4): the approval is already listed there; the user hears of it by a notice
   * with a desktop notification, and on their own computer (a local session) the approval page opens, unless the
   * caller already gave up (nobody is at the chat waiting; the notice is enough). Best effort: neither failing changes
   * the approval.
   */
  private async queue(a: Approval, session: SessionInfo, caller?: AbortSignal): Promise<void> {
    const { notices, log, redactor, approvalUi } = this.core;
    try {
      await notices.add({ kind: "approval_pending", connector: a.connector, message: redactor.redact(`${a.description.summary} — approve or reject it on the admin page (To do)`) });
    } catch (e) {
      log.warn(`approval ${a.id}: the notice could not be recorded: ${errorText(e)}`);
    }
    this.notifyPc(a, session);
    if (session.route !== "local" || approvalUi === undefined || caller?.aborted) return;
    // Not awaited: a slow opener must not eat the wait.
    void Promise.resolve()
      .then(() => approvalUi.open(a.id))
      .then(
        (opened) => { if (!opened) log.info(`approval ${a.id}: the approval page did not open`); },
        (e: unknown) => log.warn(`approval ${a.id}: opening the approval page failed: ${errorText(e)}`),
      );
  }

  /**
   * Hub mode: tells an attached PC (the session's own, else the most recent one) that a trade waits, with a link to the
   * approval page on the hub's public address. Fire and forget: a PC that is absent or silent never blocks or fails
   * the approval, the notice and the admin queue stand either way.
   */
  private notifyPc(a: Approval, session: SessionInfo): void {
    const { nodeJobs, approvalUi, log, redactor } = this.core;
    if (nodeJobs === undefined) return;
    try {
      const node = nodeJobs.pick("notify", session.node);
      if (node === undefined) { log.info(`approval ${a.id}: no attached PC to notify`); return; }
      // The plain address, not a one-time link: those die after 10 minutes or one click, an approval can wait much longer.
      // It is on the hub address that PC uses when it gave one at pairing, else on the public address (if any).
      const url = node.hub_url !== undefined && approvalUi?.url !== undefined ? approvalUi.url(a.id, node.hub_url) : approvalUi?.publicUrl?.(a.id);
      const args = { title: BRAND.product, body: redactor.redact(`Approve this trade? ${a.description.summary}`), ...(url !== undefined ? { url } : {}) };
      nodeJobs.send(node.id, "notify", args, NOTIFY_JOB_DEADLINE_MS).then(
        () => log.info(`approval ${a.id}: PC "${node.name}" notified`),
        (e: unknown) => log.info(`approval ${a.id}: the PC notification failed: ${errorText(e)}`),
      );
    } catch (e) {
      log.warn(`approval ${a.id}: notifying a PC failed: ${errorText(e)}`);
    }
  }

  /** The tool call's answer for an approval as it stands when the decision step returns. */
  private answer(a: Approval, f: Flow): Envelope {
    f.approval = this.auditApproval(a, true);
    // Sent: the run's own answer, already audited with its approval.
    if ((a.status === "executed" || a.status === "failed") && a.result) throw new Done(a.result);
    const view = { id: a.id, summary: a.description.summary, expires_at: stamp(a.expires, this.core.config.get().timezone), status: a.status };
    const result = `Read the outcome with approval_result("${a.id}"). Do not send the order again.`;
    switch (a.status) {
      case "pending":
        return {
          ok: false, cause: "needs_approval", error: "This trade waits for the user's approval; nothing has been sent yet.",
          approval: { ...view, ...this.approvalLink(a.id, f.o.session.route === "attached" ? f.o.session.hubBase : undefined) },
          next_steps: [
            "The user approves or rejects it in the admin page; the order is then sent once.",
            `If the To do page is not open, run \`${BRAND.cli} open\` and approve there.`,
            result,
          ],
        };
      case "approved":
        return { ok: false, cause: "needs_approval", error: "The user approved this trade and it is being sent now.", approval: view, next_steps: [result] };
      case "rejected":
        return {
          ok: false, cause: "needs_approval", error: "The user rejected this trade; it was not sent.", approval: view,
          next_steps: ["Do not send it again unless the user asks for it."],
        };
      default:
        return {
          ok: false, cause: "needs_approval", error: `This trade was not sent: the approval is ${a.status}${a.note ? ` (${a.note})` : ""}.`, approval: view,
          next_steps: ["Ask the user before sending it again; a new call asks for a new approval."],
        };
    }
  }

  /**
   * The admin page's plain address for a pending approval (no sign-in token; design 6.7 step 4), from the daemon's hook, on
   * `base` for an attached session (the hub address its PC uses). Left out when
   * there is no admin page (tests, tools) or it cannot build one yet; the approval waits in the queue either way.
   */
  private approvalLink(id: string, base?: string): { url?: string } {
    const make = this.core.approvalUi?.url;
    if (make === undefined) return {};
    try {
      const url = base !== undefined ? make(id, base) : make(id);
      return typeof url === "string" && url !== "" ? { url } : {};
    } catch (e) {
      this.core.log.info(`approval ${id}: no admin page link: ${errorText(e)}`);
      return {};
    }
  }

  /** The audit's view of an approval; `withStatus` for the tool call's own record, which may end before a decision. */
  private auditApproval(a: Approval, withStatus: boolean): AuditApproval {
    const d = a.decided;
    return {
      id: a.id,
      ...(d ? { method: d.by, decision: d.decision, decided_at: new Date(d.at).toISOString(), ...(d.note !== undefined ? { note: d.note } : {}) } : {}),
      ...(withStatus ? { status: a.status } : {}),
    };
  }

  /**
   * Sends an approved trade once: a limiter slot, then the connector's refresh renews its volatile params (its result
   * copied and frozen), the hash check (nothing but volatile params may differ), secrets and one send. Failures before
   * the send keep their cause and send nothing; from the send on, a missing or unclear answer (transport error,
   * timeout, 5xx, a failure while reading it) is outcome_unknown.
   */
  private async sendTrade(c: LoadedConnector, f: Flow, approved: PreparedRequest, ctx: ConnectorContext, hash: string, approvalId: string): Promise<Envelope> {
    const id = c.def.id;
    const { log, registry, config, tradeSettings } = this.core;
    // What the user turned off while it was pending stops it: the connector disabled or removed, a deny rule, deny mode.
    if (registry.get(id) === undefined) {
      const why = this.host.unusable(id, undefined);
      throw new SonbalError(why?.cause ?? "bad_request", `${why?.error ?? `${id} is not available.`} The approved trade was not sent.`, { next_steps: why?.next_steps ?? [] });
    }
    const d = checkPolicy(config.get(), { connector: id, method: approved.method, path: approved.path, effect: "trade" }, { approval: tradeSettings.get().approval });
    if (!d.allowed) throw this.host.blocked(d);

    // The limiter slot first: a wait for it must not age the timestamp refresh is about to sign.
    const limiter = this.host.limiter(c, ctx.profile, f.o.session.standalone !== undefined, approved);
    await this.host.take(limiter, id, "trade");
    let p = approved;
    if (c.module.refresh) {
      let r: unknown;
      try {
        r = await c.module.refresh(approved, ctx);
      } catch (e) {
        // Before the send (e.g. a token that could not be renewed): its own cause, and plainly nothing was sent.
        if (e instanceof SonbalError) throw new SonbalError(e.cause, `${e.message} The approved trade was not sent.`, e.extra);
        throw new SonbalError("plugin_error", `The ${id} connector's refresh failed (${errorText(e)}); the approved trade was not sent.`);
      }
      // Copied and frozen once, like the approved request: what is checked below is what is sent, read for read.
      let copy: PreparedRequest;
      try { copy = structuredClone(r) as PreparedRequest; } catch (e) {
        throw new SonbalError("plugin_error", `The ${id} connector's refresh returned a request that cannot be copied (${errorText(e)}); nothing was sent.`);
      }
      if (!copy || typeof copy !== "object" || !Array.isArray(copy.query) || !copy.headers || typeof copy.headers !== "object") {
        throw new SonbalError("plugin_error", `The ${id} connector's refresh returned no request; nothing was sent.`);
      }
      p = deepFreeze({ ...copy, shown: copy.shown ?? approved.shown, meta: copy.meta ?? approved.meta });
    }
    this.host.describe(f, p);
    // The approval covers exactly this request (volatile params aside): checked last, right before secrets go in.
    if (this.hashOf(p) !== hash) {
      log.warn(`${id}: approval ${approvalId} refused: the request changed after approval`);
      throw new SonbalError("bad_request", `${id}: the request changed after approval (more than its time-bearing params); it was not sent.`, {
        next_steps: [`This is a problem in the ${id} connector. Sending the request again asks for a new approval.`],
      });
    }
    this.host.restCheck(f, id, p);   // the host blocked this network while the trade waited: not sent
    const injected = await this.host.inject(id, f, p);
    // From here the request may reach the provider: it is never sent again, and an unclear end is outcome_unknown.
    try {
      const sent = await this.host.sendWithRetries(c, f, p, injected, limiter);
      const data = this.host.parse(sent);
      this.host.register(p, data);
      const env = this.host.respond(c, f, p, sent, data, limiter, approvalId);
      if (sent.status >= 500 && sent.status <= 599) {
        // Even when the connector reads the answer as a rate limit, a trade's 5xx stays unclear: no retry hint.
        const { retry_in_s: _r, rate_limited: _l, alternatives: _a, ...rest } = env;
        return { ...rest, cause: "outcome_unknown", error: `HTTP ${sent.status} from ${id}: the order may or may not have been placed; it was not sent again.`, next_steps: this.lookupSteps(c, p, approvalId) };
      }
      if (sent.status >= 300 && sent.status <= 399) {
        // A trade never follows a redirect (it would re-send the approved order to a path nobody approved); the
        // provider may still have acted on it.
        const location = sent.headers.get("location");
        return {
          ...env, cause: "outcome_unknown", next_steps: this.lookupSteps(c, p, approvalId),
          error: `HTTP ${sent.status} from ${id}${location ? ` (redirect to ${location})` : ""}: a trade never follows a redirect, and the provider may have acted on it; it was not sent again.`,
        };
      }
      return env;
    } catch (e) {
      // Refused before anything went out (the private-address guard): plainly not sent, not an unknown outcome.
      if (e instanceof SonbalError && e.cause === "blocked_by_policy") throw new SonbalError(e.cause, `${e.message} The approved trade was not sent.`, e.extra);
      log.warn(`${id} ${f.endpoint}: trade outcome unknown: ${errorText(e)}`);
      throw new SonbalError("outcome_unknown", `The ${id} trade was sent, but its outcome is unknown (${errorText(e)}); it was not sent again.`, {
        next_steps: this.lookupSteps(c, p, approvalId),
      });
    }
  }

  /**
   * The approval hash. A header value counts by its non-secret form: secret placeholders as their reference
   * (owner:profile:field), registered secrets (e.g. an issued token) masked.
   */
  private hashOf(p: PreparedRequest): string {
    const { broker, redactor } = this.core;
    return requestHash(p, (v) => redactor.redact(broker.references(v)));
  }

  /**
   * Next steps for a trade (or write) whose outcome is unknown: the connector's way to look the order up, and the
   * approval id when there is one.
   */
  lookupSteps(c: LoadedConnector, p: PreparedRequest, approvalId?: string): string[] {
    let hint: string | undefined;
    try {
      const h = c.module.orderLookupHint?.(p);
      if (typeof h === "string" && h.trim() !== "") hint = this.core.redactor.redact(h);
    } catch (e) {
      this.core.log.warn(`${c.def.id}: orderLookupHint failed: ${errorText(e)}`);
    }
    return [
      hint ?? FALLBACK_LOOKUP,
      approvalId !== undefined
        ? `Do not send the order again before checking. Its approval id is ${approvalId}; a connector that derives a client order id from it used it for this order.`
        : "Do not send it again before checking.",
    ];
  }
}
