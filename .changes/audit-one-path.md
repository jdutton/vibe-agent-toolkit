### Fixed

- **`vat audit` may now report problems it missed.** `--warn-unreferenced-files` checks the skills a config
  declares too, not only the others.
- **`vat audit` goes on when one manifest, SKILL.md or config cannot be read.** It names that file and audits the rest,
  where it stopped with exit code 2 or examined nothing.
- **`vat audit` reports a link it did not follow** (`SCAN_PATH_UNREADABLE`): one VAT refuses to follow, and, outside git, a
  linked SKILL.md, manifest or registry. Audit what it leads to by its own path, or exclude the link.
- **`vat audit` of a marketplace that holds a link back to itself ends.**
- **`vat audit --exclude` applies to all the audit reaches**, `--compat` and what a named plugin holds included. An excluded
  path is not counted in `examined`.
- **`vat audit` says one fault once.** What a plugin and a skill it links, a plugin and one inside it, or a check and
  `--compat` both met is one finding, at the file's real place. Counts of findings can go down.
- **`vat audit --user` applies `validation.severity`** from a config in the Claude directory, as an audit of a path does.
- **`COMPAT_NOT_CHECKED` on a plugin names the file that stopped the analysis.** A refused path outside the audited
  directory is the finding's `link`.

### Breaking

- **Library only: `analyzeCompatibility` and `checkSettingsCompatibility` require `isLeftOut`**, asked of each path they
  meet. Pass `() => false` to read every file.
- **Library only: `SkillValidationSharedContext` requires `checkUnreferencedFiles`.** Pass `false` to keep what
  `validateSkillForPackaging` reported before.
- **Library only: `PackagingValidationResult` has no `refusedPaths`.** Read the `SCAN_PATH_UNREADABLE` issues: each has
  its path as `location`, or as `link` when it is outside the root.
