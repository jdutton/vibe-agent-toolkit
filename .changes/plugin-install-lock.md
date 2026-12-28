### Breaking

- **Terraform variables files (`*.tfvars`, `*.tfvars.json`) are credentials files, never read as data rows.** A
  `resources.extractors.data` glob such as `**/*.json` that matches a `*.tfvars.json` now gives the
  `DATA_CREDENTIAL_FILE_NOT_ROUTED` warning, and a check over that file sees no rows: drop the check. A `data`
  block whose globs match only such files stops a run that reads data rows with `CONFIG_INVALID` (exit 2):
  remove those globs (the block, if none is left), or set `allowEmpty: true` in it. Rotate any secret an earlier
  version stored, run `vat cache clear`, and delete the CI cache entries that hold it.
- **Library: `@vibe-agent-toolkit/claude-marketplace` no longer exports `planPackageInstall`, `planPluginUninstall`
  or the `PluginUninstallPlan` type.** Install with `withPackageInstallPlan`, which plans and runs your apply step
  while no other VAT run changes the same plugins; uninstall with `uninstallPlugins`.
- **Library: a `blobs` row whose `frontmatter` has a top-level `__proto__` key is refused by `BlobRowSchema`,** as
  one further down already was. No command's answer changes.

### Added

- **Library: `@vibe-agent-toolkit/utils/sqlite` exports a lock between processes,** which a killed one leaves free:
  `holdSqliteLock`, with `isSqliteContended` and `sqlitePrimaryResultCode` to read why it was refused.
- **Library: `uninstallPlugins` takes `pluginKeys: { ofPackage: '<npm package>' }`** for every plugin of a package,
  chosen once no other run is at work, and each result names its `pluginKey`.
- **Library: `@vibe-agent-toolkit/claude-marketplace` exports `isAskedOfNpm`:** whether a package whose install hook
  runs was itself asked for with `npm install -g`, or came as a dependency.

### Fixed

- **`npm install -g` of two packages that each ship a plugin adds both.** Their hooks run at once, and one plugin
  could be left out. An install or uninstall of plugins now waits for another, for up to 30 s.
