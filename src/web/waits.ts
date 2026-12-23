// How long a browser read waits: used by the renderers and by what starts or steers the browser.

/** A bot check is waited out this long at most (design 6.5), polled once a second. */
export const CHALLENGE_WAIT_MS = 30_000;
/** How long a read waits for a paired extension that is not connected (one reconnect alarm period). */
export const CONNECT_WAIT_MS = 35_000;
