// Addresses that may exist only on the user's PC (design 6.8): an attached PC's session asking for one is not read on the hub.
import { isIP } from "node:net";
import { isPrivateIp, unbracket } from "../core/netaddr.js";

/** `.home.arpa` is the home network's own domain (RFC 8375). */
const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".home.arpa"];

/** Loopback names and IPs, private and link-local IPs, dotless host names, and `.local`/`.lan`/`.internal`/`.home.arpa` names. */
export function isPcSideAddress(url: URL): boolean {
  const host = unbracket(url.hostname).toLowerCase().replace(/\.$/, "");
  if (isIP(host.split("%")[0]!)) return isPrivateIp(host);
  if (!host.includes(".")) return true;   // localhost, a NAS or printer name
  return LOCAL_SUFFIXES.some((s) => host.endsWith(s));
}

/** isPcSideAddress for an address as a string; false when it is not an address. */
export function isPcSideUrl(url: string): boolean {
  try { return isPcSideAddress(new URL(url)); } catch { return false; }
}
