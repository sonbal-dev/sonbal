import { describe, expect, it } from "vitest";
import { nativeDpapi } from "../../src/core/dpapi-native.js";
import { runPowerShell } from "../../src/core/powershell.js";

const onWindows = process.platform === "win32";

describe("native DPAPI", () => {
  it("is absent off Windows", () => {
    expect(nativeDpapi("linux")).toBeUndefined();
  });

  it.runIf(onWindows)("wraps and unwraps, and reads PowerShell's blob and PowerShell reads its own", async () => {
    const d = nativeDpapi();
    if (!d) return;   // a Node without its FFI: masterkey.ts uses PowerShell
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    expect(d.unprotect(d.protect(key)).equals(key)).toBe(true);
    const ps = await runPowerShell("Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes('from-powershell'),$null,'CurrentUser'))");
    expect(d.unprotect(Buffer.from(ps.stdout.trim(), "base64")).toString()).toBe("from-powershell");
    const mine = d.protect(Buffer.from("from-node")).toString("base64");
    const back = await runPowerShell(`Add-Type -AssemblyName System.Security; [Text.Encoding]::ASCII.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${mine}'),$null,'CurrentUser'))`);
    expect(back.stdout.trim()).toBe("from-node");
    expect(() => d.unprotect(Buffer.from("not a blob"))).toThrow();
  }, 30_000);
});
