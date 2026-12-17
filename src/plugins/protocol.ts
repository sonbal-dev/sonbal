// The messages between the daemon and a plugin's child process (runner.ts, host.ts), over Node IPC with the "advanced"
// serialization (so a file's Uint8Array crosses as it is).

export interface CallMessage { id: number; method: "render"; params: unknown; keys: Record<string, string>; stateDir: string }
export interface CancelMessage { id: number; cancel: true }
export interface ReplyMessage { id: number; ok: boolean; result?: unknown; error?: PluginErrorShape }
export interface ReadyMessage { ready: true; methods: string[] }
/** What a plugin throws, as it crosses: its message, and optionally a Sonbal failure cause and when to retry. */
export interface PluginErrorShape { message: string; cause?: string; retry_in_s?: number }
