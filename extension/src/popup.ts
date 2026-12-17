// The toolbar popup: the link's state, the addresses being read, a button that closes the work window, and the control
// sessions with a Pause or Resume button each (a paused session's tabs are let go and not attached again until resumed).
import { BRAND } from "../../src/brand.js";
import type { PopupMessage, PopupStatus } from "./background.js";
import type { LinkState } from "./connection.js";
import type { PopupSession } from "./control.js";

const TEXT: Record<LinkState, { state: string; hint: string }> = {
  connected: { state: `Connected to ${BRAND.product}`, hint: "Your AI agent can read pages in this browser." },
  "no daemon": { state: `${BRAND.product} is not running`, hint: `Start ${BRAND.product}; this browser connects again within 30 s.` },
  pending: { state: "Waiting for your approval", hint: `Accept this browser on the admin page or with \`${BRAND.cli} browser status\`.` },
  refused: { state: "Connection refused", hint: "You rejected this browser. Restart the browser to ask again." },
  incompatible: {
    state: `${BRAND.product} sent a message this extension does not understand`,
    hint: `Update ${BRAND.product} and the extension (\`${BRAND.cli} browser extension install\`); this browser tries again every 30 s.`,
  },
  unverified: {
    state: `The program on ${BRAND.product}'s port could not prove it is ${BRAND.product}`,
    hint: `Nothing was sent to it. Start ${BRAND.product} (or run \`${BRAND.cli} browser extension install\` again); this browser tries again every 30 s.`,
  },
};

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const ask = <T>(m: PopupMessage): Promise<T> => chrome.runtime.sendMessage(m);

/** One control session: its label, its tab count, and Pause or Resume. */
function sessionItem(s: PopupSession): HTMLLIElement {
  const li = document.createElement("li");
  const label = Object.assign(document.createElement("span"), { className: "label", textContent: s.label });
  const tabs = Object.assign(document.createElement("span"), { className: "tabs", textContent: `${s.tabs} tab${s.tabs === 1 ? "" : "s"}${s.paused ? ", paused" : ""}` });
  const button = Object.assign(document.createElement("button"), { type: "button", textContent: s.paused ? "Resume" : "Pause" });
  button.addEventListener("click", () => { void ask({ type: s.paused ? "resume" : "pause", sessionId: s.sessionId }).then(refresh); });
  li.append(label, tabs, button);
  return li;
}

async function refresh(): Promise<void> {
  const s = await ask<PopupStatus>({ type: "status" });
  const text = TEXT[s.state];
  $("state").textContent = text.state;
  $("state").dataset.state = s.state;
  $("hint").textContent = text.hint;
  const list = $("reading");
  list.replaceChildren(...s.reading.map((url) => Object.assign(document.createElement("li"), { textContent: url })));
  list.hidden = s.reading.length === 0;
  $("idle").hidden = s.reading.length > 0;
  const sessions = s.sessions ?? [];
  $("sessions").replaceChildren(...sessions.map(sessionItem));
  $("sessions").hidden = sessions.length === 0;
  $("no-sessions").hidden = sessions.length > 0;
}

document.title = BRAND.product;
$("title").textContent = BRAND.product;
$("close").addEventListener("click", () => { void ask({ type: "close_work_window" }).then(refresh); });
void refresh();
setInterval(() => { void refresh(); }, 1000);
