### Breaking

- **`@vibe-agent-toolkit/resources`: `loadConfig` requires `startDir`** (library only). It no longer
  defaults to the current directory; pass the directory to search from.

### Added

- **`@vibe-agent-toolkit/resources`: the types `StatedShape` and `ObservedShape`**, for a custom crawl
  source: `EnumeratedPath.shape` takes `{ shape, mtime }` for a path the source looked at itself, and
  a bare `'file'` or `'directory'` for one it did not.
- **`@vibe-agent-toolkit/utils/io`: `readFile`, `unlinkSync`** (each also on `outside`),
  **`renameFileAtomicAs`, `mkdirSyncRealAs` and `entryPresentAs`**: counted operations, the `As` forms
  taking the purpose for which the call leaves the project root.
- **`@vibe-agent-toolkit/utils/process`: `spawn`**, counted, **and `openChildOutput`**, a file one child
  writes its output to while this process copies from it, with the types `ChildOutput`,
  `ChildOutputSlot` and `ChildSpawnOptions`.
- **The `io.*` work counters also cover** the crawl, the parse cache, the projection store's own
  files, the link-auth macros, the ARD and OKF file operations, one-level discovery scans and the
  supervisor of `vat validate`'s checks.
