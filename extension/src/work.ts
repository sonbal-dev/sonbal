// The work window's first tab (work.html). During a warning pass its title carries the pass's nonce (W6 Task 20): the
// daemon proves a browser window is the work window by this tab, and no page in another tab can show that title.
import { isWorkNonce, WORK_NONCE_PARAM, workWindowTitle } from "../../src/web/extension/wire.js";

const nonce = new URLSearchParams(location.search).get(WORK_NONCE_PARAM);
if (isWorkNonce(nonce)) document.title = workWindowTitle(nonce);
