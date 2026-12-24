### Changed

- **Every `vat` command starts sooner**: the `vat` launcher no longer loads Zod, YAML or git code before it
  starts the command. No action needed.

### Added

- **`@vibe-agent-toolkit/schema/exit-code`** (library only): the exit-code names of the root, without loading Zod.

### Breaking

- **`@vibe-agent-toolkit/utils/process`: `getToolVersion` and `isToolAvailable` throw when asked about git**, as
  `safeExecSync` does (library only). From `@vibe-agent-toolkit/utils/git`, call `runGit(['--version'])` and read its result.

### Fixed

- **`vat claude plugin install --dev --build` runs the build.** It looked for the CLI where no file is, so it always
  failed with "Cannot find module".
