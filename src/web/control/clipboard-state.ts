// The clipboard as daemon-wide state (B4 final review I2): one lock for every paste and every paste-shaped key, and a flag
// that says a secret is on the clipboard right now. While the flag is set, the session stages refuse a paste-shaped key
// event (Ctrl+V, Cmd+V, Shift+Insert, a `paste` command) from every client and engine except the call that is pasting the
// secret, so no other key can land the secret anywhere while it waits for the restore.
import { AsyncLocalStorage } from "node:async_hooks";
import { Mutex } from "../../core/mutex.js";
import { SonbalError } from "../../core/types.js";

/** One clipboard per daemon (per PC): every paste and every paste-shaped key, from every session, goes through this lock. */
export const CLIPBOARD_LOCK = new Mutex();

/** The refusal a paste-shaped key event gets while a secret is on the clipboard. */
export const SECRET_PASTE_BUSY = "a paste key is refused: a secret paste is in progress and the secret is on the clipboard for a moment; try again in a few seconds";

const pasting = new AsyncLocalStorage<symbol>();
let owner: symbol | undefined;

export interface SecretOnClipboard {
  /** Runs the pasting call's own Ctrl+V: its key events pass the stages that refuse everyone else's. */
  asOwner<T>(fn: () => Promise<T>): Promise<T>;
  /** The secret left the clipboard (restored or cleared, or never written). Calling it again does nothing. */
  end(): void;
}

/** Marks the clipboard as holding a secret from now until `end`. */
export function secretOnClipboard(): SecretOnClipboard {
  const token = Symbol("secret paste");
  owner = token;
  return {
    asOwner: (fn) => pasting.run(token, fn),
    end: () => { if (owner === token) owner = undefined; },
  };
}

/** Whether a paste-shaped key sent now is refused: a secret is on the clipboard and the sender is not the call pasting it. */
export function pasteKeyRefused(): boolean {
  return owner !== undefined && pasting.getStore() !== owner;
}

const CTRL = 2, META = 4, SHIFT = 8;

/**
 * Whether an `Input.dispatchKeyEvent` would paste: a key down (or char) of V with Ctrl or Meta, of Insert with Shift, the
 * Paste key, or any event that carries the `paste` editing command. Key ups never paste (and must pass, or a key stays down).
 */
export function pasteShapedEvent(params: Record<string, unknown>): boolean {
  if (params.type === "keyUp") return false;
  if (Array.isArray(params.commands) && params.commands.some((c) => typeof c === "string" && c.toLowerCase() === "paste")) return true;
  const mods = typeof params.modifiers === "number" ? params.modifiers : 0;
  const key = typeof params.key === "string" ? params.key : "";
  const code = typeof params.code === "string" ? params.code : "";
  const vk = params.windowsVirtualKeyCode ?? params.nativeVirtualKeyCode;
  if (key === "Paste" || code === "Paste") return true;
  const isV = code === "KeyV" || key.toLowerCase() === "v" || vk === 86;
  const isInsert = code === "Insert" || key === "Insert" || vk === 45;
  return (isV && (mods & (CTRL | META)) !== 0) || (isInsert && (mods & SHIFT) !== 0);
}

/**
 * The wait for the lock, bounded by the call's own time and its abort. It uses a real timer: the lock is shared by every
 * session, and the clock of a call may be a test's.
 */
export function lockWait(ms: number, signal: AbortSignal | undefined, message: string): { promise: Promise<never>; stop: () => void } {
  let stop = (): void => {};
  const promise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new SonbalError("unreachable", message)), Math.max(0, ms));
    timer.unref();
    const onAbort = (): void => reject(signal!.reason as unknown);
    signal?.addEventListener("abort", onAbort, { once: true });
    stop = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
  });
  promise.catch(() => {});
  return { promise, stop };
}
