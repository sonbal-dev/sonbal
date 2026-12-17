import { describe, expect, it } from "vitest";
import { isPrivateIp, resolvesPrivate, type LookupFn } from "../../src/core/netaddr.js";

const answers = (addrs: string[]): LookupFn => async () => addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("netaddr", () => {
  it("isPrivateIp and resolvesPrivate cover the listed ranges", async () => {
    const priv = [
      "0.0.0.0", "0.255.1.2", "10.0.0.1", "10.255.255.255", "127.0.0.1", "127.8.9.10", "100.64.0.1", "100.127.255.255",
      "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.0.8", "198.18.0.1", "198.19.255.255",
      "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
      "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "febf::1", "ff02::1", "ff0e::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:a01:203", "[::ffff:7f00:1]", "[::1]",
      "64:ff9b::808:808", "64:ff9b::1.2.3.4",
      "", "not-an-ip", "1.2.3", "300.1.1.1", "example.com", "::ffff:zzzz:1",
    ];
    for (const ip of priv) expect(isPrivateIp(ip), ip).toBe(true);
    const pub = [
      "1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.0.1",
      "192.0.1.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "169.253.1.1",
      "2606:4700::1111", "2001:4860:4860::8888", "fbff::1", "fe7f::1", "::ffff:8.8.8.8", "::ffff:808:808", "[2606:4700::1111]",
    ];
    for (const ip of pub) expect(isPrivateIp(ip), ip).toBe(false);

    // IP literals are checked directly; the lookup is not asked.
    let asked = 0;
    const counting: LookupFn = async (h, o) => { asked++; return answers(["8.8.8.8"])(h, o); };
    expect(await resolvesPrivate("127.0.0.1", counting)).toBe(true);
    expect(await resolvesPrivate("[::1]", counting)).toBe(true);
    expect(await resolvesPrivate("8.8.8.8", counting)).toBe(false);
    expect(asked).toBe(0);

    // A name is private when any of its addresses is; lookup failures and empty answers fail closed.
    expect(await resolvesPrivate("public.example.com", answers(["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"]))).toBe(false);
    expect(await resolvesPrivate("mixed.example.com", answers(["93.184.215.14", "10.0.0.5"]))).toBe(true);
    expect(await resolvesPrivate("mapped.example.com", answers(["::ffff:7f00:1"]))).toBe(true);
    expect(await resolvesPrivate("empty.example.com", answers([]))).toBe(true);
    expect(await resolvesPrivate("gone.example.com", async () => { throw new Error("ENOTFOUND"); })).toBe(true);

    // The lookup is asked for every address, in resolver order.
    let opts: unknown;
    await resolvesPrivate("public.example.com", async (h, o) => { opts = o; return answers(["1.1.1.1"])(h, o); });
    expect(opts).toEqual({ all: true, verbatim: true });
  });
});
