// The IPC protocol between the daemon's browser_run host (run-host.ts) and its Playwright child (run-child.ts, bundled to
// dist/browser-run-child.mjs), over `child_process.fork` (design 7.2). The child learns the gate address and the
// Playwright module folder from the first message only, never from its environment or its arguments (RB3). This file
// has no imports: both sides use it, and the child's bundle stays small.

/** The child's bundle, next to the daemon's (build.mjs builds it; scripts/build-mcpb.mjs ships it). */
export const RUN_CHILD_FILE = "browser-run-child.mjs";

/** What every wrapped Playwright method of an aborted call throws from the abort on (RB4). */
export const RUN_ABORTED_MESSAGE = "the call was aborted (timeout_s)";

/**
 * What a wrapped method throws when it runs for no live call: code a call left behind (a listener, a route handler, a
 * timer) after that call ended, or code in no call's context at all.
 */
export const RUN_ENDED_MESSAGE = "the browser_run call this code belongs to has ended (a listener or timer it left behind cannot act)";

/** The helper the wrapped setInputFiles, FileChooser.setFiles and Locator.drop ask before Playwright reads a file (S5, F6). */
export const CHECK_UPLOAD = "checkUpload";

// ---- daemon → child --------------------------------------------------------------------------------------------------

/** The first message: the session's browser_run engine alias on the gate, and where playwright-core is installed. */
export interface RunInit { type: "init"; cdp: string; playwrightDir: string }

/** One call. `code` is an async function body; `files` are texts the daemon read (name → content). */
export interface RunCall {
  type: "run";
  id: string;
  code: string;
  args: unknown;
  files: Record<string, string>;
  /** Playwright's default action timeout for this call (context.setDefaultTimeout, P24); the call's own limit is the host's abort. */
  timeoutMs: number;
  /** The CDP target id of the call's page (the session's current tab). */
  targetId: string;
  /** on_dialog "code": the child's no-op dialog listener is off for this call, so the code answers dialogs itself (P14). */
  onDialogCode: boolean;
}

/** Stops call `id`: every wrapped method throws from now on; `done` follows once the code settled. */
export interface RunAbort { type: "abort"; id: string }

/** The daemon's answer to helper request `hid` of call `id`. */
export interface RunHelperResult { type: "helper-result"; id: string; hid: number; ok: boolean; value?: unknown; error?: RunHelperError }

export type RunToChild = RunInit | RunCall | RunAbort | RunHelperResult;

// ---- child → daemon --------------------------------------------------------------------------------------------------

/** Sent once the child is connected to the gate. */
export interface RunReady { type: "ready" }

/** The child cannot go on (the connection failed or closed); it exits after sending this. */
export interface RunFatal { type: "fatal"; error: RunError }

/** Progress of call `id`: `"<action> <selector or url>"`, never typed text (`fill #name (5 chars)`). */
export interface RunStep { type: "step"; id: string; what: string }

/**
 * A helper request of call `id`: `checkUpload`, and sonbal's daemon helpers (run-helpers.ts asks, browser_run answers):
 * `fill` {text, targetId, mode?} (text holds placeholders, never values), `input` {tab: target id, mouse | keys | paste} (as
 * browser_input; text holds placeholders), `editorText` {text, selector, targetId, mode?} (a secret text, or mode "paste" for an
 * editor the page cannot set itself), `goto` {url, waitForChallenge?}, `fetchFile` {url}, `events` {}, `dialog` {policy}, `screenshot` {fullPage?, clip?,
 * format?, scale?}. `checkUpload` takes `{paths: string[]}` (as the code gave them) and answers `{paths: string[]}`, the
 * full paths to hand Playwright (P15: a relative path is the workspace's), or an error with cause `blocked_by_policy`.
 */
export interface RunHelper { type: "helper"; id: string; hid: number; name: string; args: unknown }

/** Call `id` ended, only once its code settled. `value` is JSON text (undefined → `null`, a non-serializable value → its String). */
export interface RunDone { type: "done"; id: string; ok: boolean; value?: string; error?: RunError }

export type RunFromChild = RunReady | RunFatal | RunStep | RunHelper | RunDone;

/** A failure as the code saw it: the error's own name and message (a page's `TypeError: …`) and its stack. */
export interface RunError {
  name: string;
  message: string;
  stack?: string;
  /** A Sonbal cause, when a Sonbal rule refused the action (`blocked_by_policy` for a refused upload). */
  cause?: string;
  next_steps?: string[];
}

/** A helper's failure as the daemon answers it. */
export interface RunHelperError { message: string; cause?: string; next_steps?: string[] }
