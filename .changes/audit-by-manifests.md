### Fixed

- **`vat audit` no longer calls a directory "Ambiguous" for having both a `plugin.json` and a `marketplace.json`**
  (`UNKNOWN_FORMAT`). It is audited as the plugin and as the marketplace, whether you name it or a directory above it, and
  each manifest that is wrong is reported by name.
- **`vat audit` gives one answer for a `.claude-plugin/` with neither manifest**: `UNKNOWN_FORMAT`, now also when you name
  the directory itself. Add the manifest, or delete the `.claude-plugin/`.
- **`vat audit` of a directory above a plugin reports a `.claude-plugin/`, or a part of the plugin, that may not be read as
  `SCAN_PATH_UNREADABLE`**, as it does when you name the plugin. It was an `UNKNOWN_FORMAT` error, so such a run may now
  exit 0.

### Breaking

- **Library only: `validate`, `detectResourceFormat`, `enumerateSurfaces` and their types are gone from
  `@vibe-agent-toolkit/agent-skills`.** Call the validator of what you have: `validateMarketplace`, `validateSkill`,
  `validateInstalledPluginsRegistry`, `validateKnownMarketplacesRegistry`, or `validatePlugin` of
  `@vibe-agent-toolkit/claude-marketplace`.
