// The smallest shared helpers. Nothing is imported here, so any file may use it, the browser extension's too.

/** What went wrong, as text. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** An object that is neither null nor a list. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
