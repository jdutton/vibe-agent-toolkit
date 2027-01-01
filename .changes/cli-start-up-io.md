### Breaking

- **`@vibe-agent-toolkit/cli` exports `vatVersion()` instead of the constant `version`** (library
  only). Call it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `changeDirectory` and `resolvePackage`** (library only); `outside` has
  `accessSync` and `openForReadingNoFollowSync`.
- **`@vibe-agent-toolkit/utils/process`: `startWorker`, `whenStandardInputEnds` and `writeOutput`**
  (library only). `writeOutput` takes the output first (`STANDARD_OUTPUT`, `STANDARD_ERROR` or `REPORT_OUTPUT`) and returns once every byte has been handed over, so a `process.exit`
  after it cuts nothing off.
- **`@vibe-agent-toolkit/cli/vat`: the `vat` command as a module.** Importing it runs the command.
- **Two work counters: `io.process.threads`** (worker threads started) **and `io.process.outputs`**
  (calls of `writeOutput`; what goes through `process.stdout` is not counted).

### Fixed

- **`vat` ends with 2, not 1, when its own `package.json` cannot be read** and Node still starts it
  (Node 24 itself refuses one it has no permission to read, and still ends with 1).
