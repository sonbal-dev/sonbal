// Turns extension/manifest.template.json into the manifest.json the build writes. It has no imports, so the build
// script (plain Node, which strips the types) can import it directly, and so can the tests.

export interface ManifestInputs {
  /** BRAND.product: the extension's name, also put into the description. */
  product: string;
  /** The program's VERSION (package.json). */
  version: string;
  /** The extension's public key (base64 DER); it fixes the extension id. */
  key: string;
}

/** The placeholder in the template's strings that becomes the product name. */
export const PRODUCT_PLACEHOLDER = "__PRODUCT__";

/**
 * The form Chrome accepts as a manifest `version` (1 to 4 dot-separated integers 0-65535, no leading zeros):
 * `version`'s numeric core ("1.2.3-beta.1+abc" -> "1.2.3"), or "0" when it has none.
 */
export function chromeVersion(version: string): string {
  const parts = version.split(/[-+]/)[0]!.split(".");
  const out: string[] = [];
  for (const p of parts.slice(0, 4)) {
    if (!/^\d+$/.test(p) || Number(p) > 65535) break;
    out.push(String(Number(p)));
  }
  return out.length > 0 ? out.join(".") : "0";
}

/** The manifest: the template with the product name filled in, `version` (and `version_name` when it differs) and `key`. */
export function buildManifest(template: Record<string, unknown>, o: ManifestInputs): Record<string, unknown> {
  const fill = (v: unknown): unknown =>
    typeof v === "string" ? v.split(PRODUCT_PLACEHOLDER).join(o.product)
      : Array.isArray(v) ? v.map(fill)
        : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
          : v;
  const version = chromeVersion(o.version);
  return {
    ...(fill(template) as Record<string, unknown>),
    version,
    ...(version !== o.version ? { version_name: o.version } : {}),
    key: o.key,
  };
}
