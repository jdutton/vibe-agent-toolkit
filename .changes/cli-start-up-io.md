### Breaking

- **`@vibe-agent-toolkit/cli` exports `vatVersion()` instead of the constant `version`** (library
  only). Call it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `changeDirectory` and `resolvePackage`** (library only).
- **`@vibe-agent-toolkit/utils/process`: `startWorker`, `whenStandardInputEnds` and `writeOutput`**
  (library only). `writeOutput` returns once every byte has been handed over, so a `process.exit` after it cuts nothing off.
- **Two work counters: `io.process.threads`** (worker threads started) **and `io.process.outputs`**
  (documents `writeOutput` wrote).

### Fixed

- **`vat` ends with 2, not 1, when its own `package.json` cannot be read.**
