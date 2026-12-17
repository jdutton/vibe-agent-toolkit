### Breaking

- **TypeScript now sees one fixed synthetic root (`/vat/vat-root`) on every machine**, so a stored answer is the same at any checkout depth. These differ from `tsc` at your real root:
  - An import, `extends`, reference or option that spells the real root's own location (`../<root directory name>/src/x.js`, or an absolute path into the root) stays unresolved where `tsc` resolves it. Spell it relative to the root.
  - A root inside a `node_modules` directory is no longer treated as external library code throughout.
  - An output of one root that lies inside another root is absent in the other (output maps are per root).
  - An output file outside the root is absent, so an import `tsc` redirects through it to its source (an `outDir` of `../dist`) is `unresolved`.
  - A real path spelled `/vat/vat-root/...` is read as inside the root.
  - A backslash in a config path is a separator on every OS, so a file whose name contains `\` on Linux or macOS is read as a nested path. Rename the file.
  - A climb that re-enters through a directory named `vat-root` (any case on a case-folding root) reads the root's own file.
  - Case folding comes from a probe of the root. It answers "folds" when the OS refuses the stat, when the root path has no cased segment, or when the file system reports inode 0, so on such a Linux root resolution now folds case where it did not before.
- **`tsconfig_paths.target` is relative to its base path** where `${configDir}` used to make it absolute.
- **`resolve.ts.hosts` counts one resolution-cache pair per walked config**, no longer one per config and owning manifest. A config served from the store adds none.

### Added

- **Warm runs serve the `tsconfig_*` relations and the resolved import graph from the store.** A demanded config is recomputed only when something it read changed; every other config is served, and a fully served run loads no TypeScript and starts no parse worker. The first run on a store computes everything, as before.
- **A third store tier holds those answers**, evicted by its own ledger with a default budget of 256 MB. A run whose stored answers are evicted mid-run recomputes and answers, never refuses.
- **`reduce.*` work counters** (`VAT_WORK_COUNTERS`) report configs served, recomputed and why, and the recorded calls validated.
- **`@vibe-agent-toolkit/utils/recorded-calls`** is a published recorder: record what one computation asked and what it was told, and keep its result while every recorded answer still holds. `foldsCase` and `contentAnswer` ship on `./fs` beside it.
