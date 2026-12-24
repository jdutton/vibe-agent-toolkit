### Breaking

- **`vat-compile-resources compile` refuses a markdown file outside the input directory**, and exits 1. A pattern such
  as `../other/*.md` wrote the result outside the output directory, over any file of that name. Give the directory
  that holds the file as the input.
- **`vat verify` and `vat claude marketplace validate` fail on a plugin whose `hooks/hooks.json` or `.mcp.json` Claude
  cannot load**: not JSON, in UTF-16, or with a byte-order mark (`PLUGIN_INVALID_JSON`). They passed it. Correct the file.
- **`vat build` and `vat claude plugin build` refuse such a file when a `files:` entry maps it into the plugin**
  (`INPUT_UNREADABLE`). They shipped it.
- **`MarketplaceSource` (`@vibe-agent-toolkit/claude-marketplace`) is an object with a string `source` and any other
  fields** (library only), as is what `MarketplaceSourceSchema` returns. Check a field's type before you use it.
- **`validateSkill` (`@vibe-agent-toolkit/agent-skills`) requires the option `unreadable`** (library only): `'refuse'` to
  throw on a directory of the skill it cannot list, `'report'` to file `SCAN_PATH_UNREADABLE` and go on.

### Changed

- **`vat build` and `vat claude plugin build` warn of a plugin's files that git does not track, and so are not in the built
  plugin**, as they did of a skill directory. Run `git add` on what should ship, or ignore it.
- **`vat audit --compat --settings` reports a conflict over the hooks of a plugin that keeps them in `hooks/hooks.json`.**
  It saw only a `hooks.json` in the plugin's own directory.

### Fixed

- **A settings file that names a marketplace by `git`, `directory`, `file`, `settings`, `skills-dir` or `pathPattern`
  is read.** `vat audit settings` refused it and exited 2; `vat audit --compat --settings` warned, left out the
  settings check and exited 0.
- **`vat audit`, `vat claude marketplace validate` and `vat claude marketplace publish` refused a `plugin.json` or
  `marketplace.json` with a byte-order mark**, which Claude loads. They read it, and `vat audit --compat` checks
  such a plugin and keeps to the `defaults.targets` of such a marketplace.
- **`vat audit settings` said of every marketplace on GitHub that its repository is private when `GITHUB_TOKEN` is not
  set.** It says that a private repository would need the token.
- **`vat audit` told you to add a file that a plugin's manifest names when the system refuses to show it.** It reports
  only what it could not read.
- **On Windows, `vat audit` could print the absolute path of a file the system refused to open.** The finding now names it
  relative to what was audited, as on other systems.
