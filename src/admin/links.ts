// The one-time links to the admin page, and the approvals page opening by itself for a waiting trade.
import type { ApprovalUi } from "../core/index.js";
import { hasScreen } from "../core/screen.js";
import type { AdminLinks } from "../mcp/tools/common.js";
import { listenAddress } from "../server/mode.js";
import { openUrl } from "./open.js";
import { CONNECT_PREFIX } from "./screens/secrets.js";
import { type AdminContext } from "./context.js";

/**
 * The approvals page opens at most once a minute while other approvals still wait: the page already open lists every
 * waiting trade (it reloads when that list changes). With nothing else waiting it opens at once (the page may have been
 * closed after the last decision). An open that did not start does not count. The desktop notice goes out every time.
 */
const OPEN_EVERY_MS = 60_000;

/** The addresses of the admin page that others hand out or open, and how a waiting trade is shown. */
export function createLinks(cx: AdminContext): { links: AdminLinks; approvalUi: ApprovalUi } {
  const { core, o, auth, base } = cx;

  // A link opened on this machine (every full one is) does not go out and back through the tunnel when a person sees this
  // screen: the page opens while the tunnel is down too.
  const ownBase = (): string => {
    if (!o.server || !hasScreen()) return base();
    const { host } = listenAddress(core.config.get());
    return ["127.0.0.1", "localhost", "0.0.0.0", "::"].includes(host) ? `http://127.0.0.1:${o.port()}` : base();
  };
  const approvalsPath = (id?: string): string => (id === undefined ? "/approvals" : `/approvals#${encodeURIComponent(id)}`);
  const links: AdminLinks = {
    secretUrl(connector, profile, fields, opts) {
      const q = new URLSearchParams();
      if (profile !== undefined) q.set("profile", profile);
      if (fields?.length) q.set("fields", fields.join(","));
      for (const [f, v] of Object.entries(opts?.prefill ?? {})) q.set(`prefill_${f}`, v);
      const target = `/secrets/${encodeURIComponent(connector)}${q.size ? `?${q}` : ""}`;
      return `${opts?.base ?? (opts?.full ? ownBase() : base())}/?t=${auth.oneTime(target, opts?.full ? "full" : "keys")}`;
    },
    connectUrl(connector, profile, opts) {
      const q = new URLSearchParams();
      if (profile !== undefined) q.set("profile", profile);
      const target = `${CONNECT_PREFIX}${encodeURIComponent(connector)}${q.size ? `?${q}` : ""}`;
      return `${opts?.base ?? (opts?.full ? ownBase() : base())}/?t=${auth.oneTime(target, opts?.full ? "full" : "keys")}`;
    },
    open: o.open ?? openUrl,
    adminUrl: () => `${ownBase()}/?t=${auth.oneTime("/", "full")}`,
    allowUrl: () => `${ownBase()}/?t=${auth.oneTime("/allow", "full")}`,
    approvalUrl: (id) => `${ownBase()}/?t=${auth.oneTime(approvalsPath(id), "full")}`,
  };

  // What the core uses for a waiting trade. The answer's url is the bare page address (no token: a client must never
  // hold a link that can approve); the daemon opens its own full link on this computer, coalesced.
  let openedAt: number | undefined;
  const approvalUi: ApprovalUi = {
    url: (id, at) => `${at ?? base()}${approvalsPath(id)}`,
    publicUrl: (id) => (o.server?.publicBase === undefined ? undefined : `${o.server.publicBase}${approvalsPath(id)}`),
    async open(id) {
      const now = core.clock.now();
      const othersWait = core.approvals.pending().some((a) => a.id !== id);
      if (openedAt !== undefined && now - openedAt < OPEN_EVERY_MS && othersWait) {
        core.log.info(`approval ${id}: the approvals page opened ${Math.round((now - openedAt) / 1000)} s ago lists it; not opened again`);
        return true;
      }
      openedAt = now;   // set before the open starts, so approvals made meanwhile do not open a tab each
      let started = false;
      try {
        started = await links.open(links.approvalUrl(id));
        return started;
      } finally {
        if (!started) openedAt = undefined;
      }
    },
  };

  return { links, approvalUi };
}
