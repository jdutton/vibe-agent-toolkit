### Breaking

- **Terraform variables files (`*.tfvars`, `*.tfvars.json`) are credentials files, never read as data rows.** A
  `resources.extractors.data` glob that matches one now gives the `DATA_CREDENTIAL_FILE_NOT_ROUTED` warning, and a
  check over it sees no rows. If a glob such as `**/*.json` matched one before, run `vat cache clear` and delete the
  CI cache entries that hold its values.

### Added

- **Library: `@vibe-agent-toolkit/utils/sqlite` exports a lock between processes,** which a killed one leaves free:
  `holdSqliteLock`, with `isSqliteContended` and `sqlitePrimaryResultCode` to read why it was refused.
- **Library: `@vibe-agent-toolkit/claude-marketplace` exports `withPluginStateLock` and `pluginStateLockPath`.** Hold it
  around `planPackageInstall` and the apply of its plan; `uninstallPlugins` holds it itself.

### Fixed

- **`npm install -g` of two packages that each ship a plugin adds both.** Their hooks run at once, and one plugin
  could be left out. An install or uninstall of plugins now waits for another, for up to 30 s.
