// Which files under connectors/ the build copies into dist/connectors: definitions and the API lists beside them
// (<id>/apis.json, <id>.apis.json), which the registry reads at run time (src/connectors/registry.ts catalogFileOf).
export function shipsConnectorFile(name) {
  return name.endsWith(".yaml") || name.endsWith("apis.json");
}
