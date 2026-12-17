// Fills key_expires from the provider: a connector whose module can read its keys' end date (ConnectorModule.keyExpiry)
// gets the date stored after its keys are saved without one (design 8 section 7).
import type { Core } from "./index.js";
import { KEY_EXPIRES, validExpiryDate } from "./key-expiry.js";

const SESSION = { id: "key-expiry", client: "sonbal", route: "local" as const, capabilities: {} };

/**
 * Asks the provider for the end date of a profile's keys and stores it as key_expires when it differs from the stored
 * one. Undefined when the connector cannot tell (no hook, no keys, or the provider did not say); never throws.
 */
export async function fillKeyExpiry(core: Core, connector: string, profile: string): Promise<{ date: string; stored: boolean } | undefined> {
  const mod = core.registry.get(connector)?.module;
  if (!mod?.keyExpiry) return undefined;
  try {
    const ctx = core.pipeline.context(connector, profile, { tool: "key_expiry", session: SESSION, mode: "get" });
    const date = await mod.keyExpiry(ctx);
    if (date === undefined || !validExpiryDate(date)) return undefined;
    if (core.vault.resolveField(connector, profile, KEY_EXPIRES)?.value === date && core.vault.list(connector).some((e) => e.profile === profile && e.field === KEY_EXPIRES)) {
      return { date, stored: false };
    }
    await core.vault.set(connector, profile, KEY_EXPIRES, date, { source: "tool", secret: false });
    await core.audit.write({
      session: { client: "sonbal", id: SESSION.id, route: "local" }, tool: "key_expiry", connector, effect: "admin",
      note: `stored ${connector}.${profile}.${KEY_EXPIRES} = ${date} (the provider's key list)`,
    }).catch(() => {});
    return { date, stored: true };
  } catch (e) {
    core.log.info(`key expiry of ${connector}.${profile} from the provider: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/**
 * After keys were saved: when `fields` hold a key (not key_expires itself), asks the provider for the end date in the
 * background. The save never waits for it.
 */
export function fillAfterStore(core: Core, connector: string, profile: string, fields: string[]): void {
  if (fields.includes(KEY_EXPIRES) || !fields.some((f) => f !== KEY_EXPIRES)) return;
  if (!core.registry.get(connector)?.module?.keyExpiry) return;
  void fillKeyExpiry(core, connector, profile);
}
