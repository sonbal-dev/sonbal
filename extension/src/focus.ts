// A page's pop-up window takes the focus when the user is in another window of the same browser: what they type next would
// go into it. This gives the focus back to the window they were in. Where the user works in the session's own window
// (they were asked to sign in there) its pop-ups are theirs, and nothing is moved.

/** Windows reports "no window" before each switch between two windows: a longer gap means the user was in another app. */
const SWITCH_MS = 300;
/** When the pop-up may not have the focus yet: looked at again after these waits. */
const LOOKS_MS = [0, 80, 200, 400, 800];

export class FocusKeeper {
  private now: number | undefined;
  private before: number | undefined;
  private leftAt: number | undefined;

  constructor() {
    chrome.windows.onFocusChanged.addListener((id) => this.changed(id));
    void chrome.windows.getLastFocused().then((w) => { if (this.now === undefined && w.focused) this.now = w.id; }).catch(() => { /* no window yet */ });
  }

  private changed(id: number): void {
    if (id === -1) { this.leftAt = Date.now(); return; }
    const away = this.leftAt !== undefined && Date.now() - this.leftAt > SWITCH_MS;
    this.leftAt = undefined;
    if (id === this.now) return;
    this.before = away ? undefined : this.now;
    this.now = id;
  }

  /** `tabId` was opened by `openerTabId`, a tab Sonbal drives: a window of its own does not keep the user's focus. */
  async giveBack(tabId: number, openerTabId: number): Promise<void> {
    const at = async (id: number): Promise<number | undefined> => (await chrome.tabs.get(id).catch(() => undefined))?.windowId;
    const [popup, opener] = await Promise.all([at(tabId), at(openerTabId)]);
    if (popup === undefined || popup === opener) return;
    for (const ms of LOOKS_MS) {
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      const w = await chrome.windows.get(popup).catch(() => undefined);
      if (w === undefined) return;
      if (!w.focused) continue;
      const user = this.now === popup ? this.before : this.now;
      if (user !== undefined && user !== popup && user !== opener) await chrome.windows.update(user, { focused: true }).catch(() => { /* closed meanwhile */ });
      return;
    }
  }
}
