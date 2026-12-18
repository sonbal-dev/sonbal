// DPAPI (CryptProtectData / CryptUnprotectData, current user) called through Node's built-in FFI, so the master key is
// wrapped and unwrapped in about 2 ms instead of starting PowerShell (0.4-2 s, the most of a daemon start). Node's FFI is
// experimental: when it is missing (Node 22-25), refuses, or the call fails, masterkey.ts falls back to PowerShell, and
// the two read each other's blobs (checked both ways, 2026-12-18).

export interface NativeDpapi {
  protect(data: Buffer): Buffer;
  unprotect(data: Buffer): Buffer;
}

/** CRYPTPROTECT_UI_FORBIDDEN: never show a prompt (the daemon has no window). */
const UI_FORBIDDEN = 1;

type Ffi = {
  dlopen(path: string, defs: Record<string, { arguments: string[]; return: string }>): { functions: Record<string, (...a: unknown[]) => unknown> };
  getRawPointer(b: Buffer): bigint | number;
  toBuffer(p: bigint, len: number): ArrayBuffer | Uint8Array;
};

/** The FFI module without its "experimental" warning on stderr (the CLI shares this code). */
function loadFfi(): Ffi | undefined {
  const get = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof get !== "function") return undefined;
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (String(w instanceof Error ? w.message : w).includes("FFI")) return;
    (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try { return get("node:ffi") as Ffi | undefined; } catch { return undefined; } finally { process.emitWarning = emit; }
}

/** The native DPAPI on Windows when Node's FFI can reach it, else undefined. Never throws. */
export function nativeDpapi(platform: NodeJS.Platform = process.platform): NativeDpapi | undefined {
  if (platform !== "win32") return undefined;
  try {
    const ffi = loadFfi();
    if (!ffi) return undefined;
    const P = "pointer";
    const sig = { arguments: [P, P, P, P, P, "uint32", P], return: "int32" };
    const crypt = ffi.dlopen("crypt32.dll", { CryptProtectData: sig, CryptUnprotectData: sig }).functions;
    const kernel = ffi.dlopen("kernel32.dll", { LocalFree: { arguments: [P], return: P } }).functions;
    const ptr = (b: Buffer): bigint => BigInt(ffi.getRawPointer(b));
    const call = (fn: (...a: unknown[]) => unknown, src: Buffer): Buffer => {
      // Own memory (Buffer.alloc never uses Node's shared pool), kept referenced until the call returns.
      const data = Buffer.alloc(Math.max(src.length, 1)); src.copy(data);
      const blobIn = Buffer.alloc(16); blobIn.writeUInt32LE(src.length, 0); blobIn.writeBigUInt64LE(ptr(data), 8);   // DATA_BLOB
      const blobOut = Buffer.alloc(16);
      if (!fn(ptr(blobIn), 0n, 0n, 0n, 0n, UI_FORBIDDEN, ptr(blobOut))) throw new Error("DPAPI refused the call");
      const len = blobOut.readUInt32LE(0);
      const out = blobOut.readBigUInt64LE(8);
      try { return Buffer.from(new Uint8Array(ffi.toBuffer(out, len))); } finally { kernel.LocalFree!(out); }
    };
    return { protect: (d) => call(crypt.CryptProtectData!, d), unprotect: (d) => call(crypt.CryptUnprotectData!, d) };
  } catch {
    return undefined;
  }
}
