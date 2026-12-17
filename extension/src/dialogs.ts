// Content script, run in each frame's own world at document_start (manifest content_scripts), before any of the
// page's scripts. It does nothing in the user's own tabs: only a reading work tab's responses carry this install's
// dialog token (a session rule scoped to those tabs adds it as a Server-Timing metric), and there it answers the
// page's dialogs as a reader would. Chrome cancels a dialog in a window that is not in front, so a page that asks
// "continue?" at the very top of its HTML would send the read away before the reader's own injection on commit could
// run. A response that carries no token (a service worker's answer, maybe a cached one) is left to that injection.
import { answerIfMarked, DIALOG_KEY, DIALOG_TOKEN } from "./dialog-answer.js";

answerIfMarked(DIALOG_TOKEN, DIALOG_KEY);
