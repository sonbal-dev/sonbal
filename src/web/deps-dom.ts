// The DOM library alone, for daemon code that parses a page without converting it (the sign-in checks of detect.ts).
// Importing it from here, not from deps.ts, keeps the converter libraries out of the daemon bundle.
export { parseHTML, DOMParser } from "linkedom";
