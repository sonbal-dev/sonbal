// The page hook's script (hook.js, MAIN world, an IIFE). It makes a random channel name, hands it to the bridge only as
// the one synchronous answer to the bridge's ASK (see hook-channel.ts), and then reports as a string in a DOM event of
// that name.
import { HOOK_ANNOUNCE, HOOK_ASK, HOOK_READY } from "./hook-channel.js";
import { installHook } from "./hook.js";

// Taken now: a page that patches EventTarget.prototype, CustomEvent or Reflect later does not reach what the hook uses.
const doc = document, fire = EventTarget.prototype.dispatchEvent, listen = EventTarget.prototype.addEventListener, Event_ = CustomEvent, apply = Reflect.apply;
const random = crypto.getRandomValues.bind(crypto), bytes = new Uint8Array(16);
random(bytes);
let name = "";
for (let i = 0; i < bytes.length; i++) name += (bytes[i]! + 256).toString(16).slice(1);
const send = (type: string, detail: string): void => { apply(fire, doc, [new Event_(type, { detail })]); };
let answered = false;
apply(listen, doc, [HOOK_ASK, () => {
  if (answered) return;
  answered = true;
  send(HOOK_ANNOUNCE, name);
}]);
send(HOOK_READY, "");   // a bridge that started before this script asks now
installHook(window as unknown as Record<string, unknown>, (json) => { send(name, json); });
