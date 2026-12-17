// The bridge's script (hook-bridge.js, ISOLATED world, an IIFE).
import { startBridge } from "./hook-bridge.js";

startBridge(document, () => location.href, (m) => { try { void chrome.runtime.sendMessage(m).catch(() => {}); } catch { /* the extension was reloaded */ } }, (type) => new CustomEvent(type, { detail: "" }));
