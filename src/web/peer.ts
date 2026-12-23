// Who is at the other end of a local connection.

/** Whether `remoteAddress` is this computer (127.0.0.0/8 or ::1, also IPv4-mapped). */
export function acceptsPeer(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const a = remoteAddress.toLowerCase().startsWith("::ffff:") ? remoteAddress.slice(7) : remoteAddress;
  if (a === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  return m !== null && m.slice(1).every((x) => Number(x) <= 255);
}
