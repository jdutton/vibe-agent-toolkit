### Breaking

- **`vat audit` of a plugin or a marketplace audits everything beneath it, as an audit of the directory above does**: a
  skill at any depth, a plugin in a plugin, and a plugin the marketplace does not list. A run that exited 0 may now exit 1.
- **`vat audit` of a marketplace whose `marketplace.json` is broken, or sits beside a `plugin.json` or a `SKILL.md`, audits
  what is beneath it too.** A run that exited 0 may now exit 1.
- **A plugin or a marketplace that you name honours `--exclude` and `resources.exclude` for all but its own manifest.** Leave
  out what you do not want with either.
- **A `SKILL.md` beside the manifest you name is left out by `--exclude` or `resources.exclude`**, as any other file is. A run
  that exited 1 for it may now exit 0.
- **A listed plugin whose `plugin.json` either names is no longer audited as a plugin when you name the marketplace**, as it
  was not from above; the skills in it still are.
- **Library only: `validate`, `detectResourceFormat`, `enumerateSurfaces` and their types are gone from
  `@vibe-agent-toolkit/agent-skills`.** Call the validator of what you have: `validateMarketplace`, `validateSkill`,
  `validateInstalledPluginsRegistry`, `validateKnownMarketplacesRegistry`, or `validatePlugin` of
  `@vibe-agent-toolkit/claude-marketplace`.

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
- **`vat audit` reports a `CLAUDE.md` in a plugin that is inside another plugin once**, not once for each. Library:
  `validatePlugin` takes `searchTree: false` to leave that search to its caller, and `extractClaudePluginInventory` and
  `extractClaudeMarketplaceInventory` take `skipUnexpected: true` to leave `unexpected` empty, for a caller that walks
  the tree itself.
- **`vat audit` audits a plugin or a marketplace once, whatever paths lead to it**: links, or a listing in another letter
  case than the disk's. It is reported by the path the scan met it at, `kid` and not `Kid` or a link to it; one the scan did
  not meet is reported by the listed path, and `--exclude` is matched against that. An audit of marketplaces in
  marketplaces no longer takes twice as long for each level.
- **`vat audit` names each listed plugin that may not be read, or whose `.claude-plugin/` may not be, by each path it is listed
  by**, when several links lead to one, and though the scan meets a skill in it.
- **`vat audit` audits a skill once, however many links to its directory lead to it**, by the path the scan met it at,
  also when a plugin ships it by one path and a later walk meets it by another. In git, a `SKILL.md` that is itself a link is
  reported apart from the skill it leads to only where what it says differs.
- **`vat audit` no longer stops on `INTERNAL_ERROR` at a `marketplace.json` whose `plugins` is not a list.** It is
  `MARKETPLACE_INVALID_SCHEMA`, and the rest is audited. Library: `extractClaudeMarketplaceInventory` lists no plugin of it.
- **`vat audit --no-recursive` no longer reports a broken `SKILL.md` below the top level of a directory that is no plugin**,
  a marketplace for one, and that nothing declares. It already left out a sound one, so such a run may now exit 0.
- **`vat audit` no longer stops on `INTERNAL_ERROR` at a link that git tracks as `installed_plugins.json` or
  `known_marketplaces.json` and that leads to a plugin.** The link is `UNKNOWN_FORMAT`, and the rest is audited.
- **`vat audit` no longer reports a `.claude-plugin/`, or a whole plugin directory, that is in the git index and not on
  disk**, in a sparse checkout for one.
