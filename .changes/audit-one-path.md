### Fixed

- **`vat audit` may now report problems it missed.** `--warn-unreferenced-files` checks the skills a config
  declares too, not only the others, but not a file that the config declares as a skill of its own. It no longer reports
  markdown in a `node_modules/` beneath a skill.
- **`vat audit` goes on when one manifest, SKILL.md or config cannot be read.** It names that file and audits the rest,
  where it stopped with exit code 2 or examined nothing.
- **`vat audit` reports a linked SKILL.md, manifest or registry that it did not follow** (`SCAN_PATH_UNREADABLE`): outside
  git, with `--include-artifacts`, or where VAT refuses the link. Audit what it leads to by its own path, or exclude the
  link. Still not mentioned: a linked directory that was not entered, and, when you name the plugin itself, a broken link
  in it.
- **`vat audit` of a marketplace that holds a link back to itself ends.**
- **`vat audit --exclude` applies to all the audit reaches**, `--compat` and what a named plugin holds included. Every
  pattern is read from the directory you name, also for a marketplace's plugins, and one that ends in a slash (`vendor/`)
  leaves out the directory itself. An excluded path is not counted in `examined`.
- **`vat audit` says a finding once for each skill, plugin, marketplace or registry file that has it**, at its most severe rating. One
  finding stands for another in one case only: `SCAN_PATH_UNREADABLE` of a path that a skill or a plugin already reports
  as unreadable, at least as severely, is not said again of the run, nor a second time of that
  skill or plugin. Before, a finding could also be lost to one of another code, or to one that `--exclude` or a severity then hid. With `--compat` or `--settings`, a file that the check needs and
  cannot use has a `COMPAT_NOT_CHECKED` beside its own finding: that answer for the plugin is incomplete.
- **`vat audit` reports a SKILL.md that only its plugin links to as `SKILL_MISSING_FRONTMATTER`**, not `PLUGIN_INVALID_JSON`,
  when it has no usable frontmatter.
- **`vat audit` reports a skill whose `files:` source may not be read**, and checks the rest of that skill. Before, the skill
  was not examined, and `--exclude` over the source hid that.
- **`MARKETPLACE_PLUGIN_SOURCE_MISSING` no longer says a source does not exist** when it is there and is not a directory
  inside the marketplace.
- **`COMPAT_NOT_CHECKED` on a plugin names the file that stopped the analysis.** A refused path outside the audited
  directory is the finding's `link`.

### Breaking

- **`vat audit --exclude` matches a path outside the directory you name only as it is written from there**: `../dist/**`.
  `dist/**` and `**/dist/**` no longer leave out a `dist/` beside or above that directory, which could hide a file that a
  skill needs and that could not be read.
- **Library only: `enumerateSurfaces` no longer throws on a refused part.** A SKILL.md behind a link VAT will not follow is a
  surface, and a `marketplace.json` that is a directory is none.
- **`vat inventory` of a plugin files a failed link walk at the path that was refused**, once for the plugin, and not once
  for each skill that links to it.
- **Library only: `analyzeCompatibility` and `checkSettingsCompatibility` require `isLeftOut`**, asked of each path they
  meet. Pass `() => false` to read every file.
- **Library only: `SkillValidationSharedContext` requires `checkUnreferencedFiles`.** Pass `false` to keep what
  `validateSkillForPackaging` reported before, or `{ isDeclaredSkill }` to look for them.
- **Library only: `PackagingValidationResult` has no `refusedPaths`.** Read the `SCAN_PATH_UNREADABLE` issues: each has
  its path as `location`, or as `link` when it is outside the root.
- **Library only: `assumeProjectRoot`** (`@vibe-agent-toolkit/utils/io`) is new: it makes `findProjectRoot` answer with a
  directory whose config could not be examined, until `resetProjectRootCaches`.
- **Library only: `crawlDirectory` takes `isRecordEnough`**, which says of which committed files git's index is enough to
  know that they are no link, even where one was since replaced by a link and not staged. Omitted, each file is looked at
  as before.
