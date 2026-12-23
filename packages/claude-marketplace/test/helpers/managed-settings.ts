/** `managed-settings-path.js` with the managed settings beneath the test's own CLAUDE_CONFIG_DIR, not this machine's. */
export function managedBeneathConfigDir(actual: object): object {
  return { ...actual, getManagedSettingsCandidatePaths: () => [`${process.env['CLAUDE_CONFIG_DIR'] ?? ''}/managed.json`] };
}
