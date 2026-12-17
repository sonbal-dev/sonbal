// Turns on admin.block_requests for a core (connectors and the web reader then refuse its admin page), for tests of
// that refusal; the setting is off by default.
export function blockAdminRequests(core: { config: { get(): unknown } }): void {
  const config = core.config as { get(): Record<string, unknown> };
  const get = config.get.bind(config);
  config.get = () => {
    const c = get();
    return { ...c, admin: { ...(c.admin as object | undefined), block_requests: true } };
  };
}
