// The time limits of browser_run and browser_login, which the shared call code needs too.

/** timeout_s: the call's limit, by default and at most (7.2). */
export const RUN_TIMEOUT_DEFAULT_S = 60;
export const RUN_TIMEOUT_MAX_S = 300;

/** browser_login: the sign-in's own limit (a page load, a step, the judge, a code) when `timeout_ms` is not given. */
export const LOGIN_LIMIT_MS = 120_000;
/** browser_login `wait`: the default and the most `timeout_s` may be. */
export const WAIT_DEFAULT_S = 120;
export const WAIT_MAX_S = 600;
/** What a wait's call limit holds beyond `timeout_s`: the last look, the screenshot, the answer. */
export const LOGIN_WAIT_MARGIN_MS = 15_000;
