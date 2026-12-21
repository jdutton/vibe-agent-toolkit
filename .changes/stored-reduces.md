### Added

- **Warm runs serve the `tsconfig_*` relations and the resolved import graph from the store.** A config is recomputed only when something it read changed; a fully served run loads no TypeScript and starts no parse worker. TypeScript reads one fixed synthetic root on every machine, so a few spellings resolve differently from `tsc` at your real root; they are listed under "Limits of the synthetic root" in `docs/architecture/fact-extractors.md`.
- **A third store tier holds those answers**, evicted by its own ledger with a default budget of 256 MB of logical row bytes (the row-set tier's measure: the size on disk is not measured). It is independent of the other two: a large reduce corpus never evicts blob facts or row sets, and the reverse. A run whose stored answers are evicted mid-run recomputes and answers.
- **`reduce.*` work counters** (`VAT_WORK_COUNTERS`) report configs served, recomputed and why, and the recorded calls validated.
- **`@vibe-agent-toolkit/utils/recorded-calls`** is a published recorder: record what one computation asked and what it was told, and keep its result while every recorded answer still holds. On `@vibe-agent-toolkit/utils/io` ship `foldsCase` and `contentAnswer`.

### Changed

- The meanings the `resolve.*` work counters took with the stored reduces (counted for served configs too, `entriesListed` per root with invocations) and the base-relative `tsconfig_paths.target` for a `${configDir}` target change behaviour that is newer than 0.2.0-rc.18 and unreleased, so nothing breaks for a released adopter.
