### Fixed

- **`vat audit` no longer calls a directory "Ambiguous" for having both a `plugin.json` and a `marketplace.json`**
  (`UNKNOWN_FORMAT`). It is audited as the plugin and as the marketplace, whether you name it or a directory above it, and
  each manifest that is wrong is reported by name.
- **`vat audit` gives one answer for a `.claude-plugin/` holding files directly in it, but neither manifest**:
  `UNKNOWN_FORMAT`, now also when you name the directory itself, or a marketplace that lists it. Such a run may now exit 1.
  Add the manifest, or delete the `.claude-plugin/`.
- **`vat audit` of a directory above a plugin reports a `.claude-plugin/`, or a part of the plugin, that may not be read as
  `SCAN_PATH_UNREADABLE`**, as it does when you name the plugin. It was an `UNKNOWN_FORMAT` error, so such a run may now
  exit 0.
- **`vat audit` reports a `CLAUDE.md` in a skill that no plugin's validation searches** (`PACKAGED_AGENT_INSTRUCTION_FILE`): one
  in a directory with a `marketplace.json`, or in a plugin with a part that may not be read. It said nothing of it.
- **`vat audit` no longer stops on `INTERNAL_ERROR` at a link that git tracks as `installed_plugins.json` or
  `known_marketplaces.json` and that leads to a plugin.** The link is `UNKNOWN_FORMAT`, and the rest is audited.
- **`vat audit` no longer reports a `.claude-plugin/`, or a whole plugin directory, that is in the git index and not on
  disk**, in a sparse checkout for one.

### Added

- **Library only: `marketplaceListsItself` of `@vibe-agent-toolkit/agent-skills`** says whether a marketplace lists its own
  directory as a plugin, or `undefined` when its manifest may not be read.

### Breaking

- **Library only: `validate`, `detectResourceFormat`, `enumerateSurfaces` and their types are gone from
  `@vibe-agent-toolkit/agent-skills`.** Call the validator of what you have: `validateMarketplace`, `validateSkill`,
  `validateInstalledPluginsRegistry`, `validateKnownMarketplacesRegistry`, or `validatePlugin` of
  `@vibe-agent-toolkit/claude-marketplace`.
