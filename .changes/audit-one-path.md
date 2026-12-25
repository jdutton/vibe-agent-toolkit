### Fixed

- **`vat audit` may now report problems it missed.** `--warn-unreferenced-files` checks the skills a config
  declares too, not only the others.

### Breaking

- **Library only: `SkillValidationSharedContext` requires `checkUnreferencedFiles`.** Pass `false` to keep what
  `validateSkillForPackaging` reported before.
