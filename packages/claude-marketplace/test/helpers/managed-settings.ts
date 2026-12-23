/**
 * `managed-settings-path.js` with every managed settings file, the one Windows used to have included, beneath the
 * test's own CLAUDE_CONFIG_DIR, not this machine's. Each path is asked for when it is used, so a test sets the
 * directory first.
 */
export function managedBeneathConfigDir(actual: object): object {
  const beneath = (name: string): string => `${process.env['CLAUDE_CONFIG_DIR'] ?? ''}/${name}`;
  const own = { ...actual, getManagedSettingsCandidatePaths: () => [beneath('managed.json')] };
  return Object.defineProperty(own, 'WINDOWS_LEGACY_MANAGED_SETTINGS_PATH', { enumerable: true, get: () => beneath('legacy.json') });
}
