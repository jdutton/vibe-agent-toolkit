### Added

- **Warm runs serve the `tsconfig_*` relations and the resolved import graph from the store.** A config is recomputed only when something it read changed; a fully served run loads no TypeScript and starts no parse worker. TypeScript reads one fixed synthetic root on every machine, so a few spellings resolve differently from `tsc` at your real root; they are listed under "Limits of the synthetic root" in `docs/architecture/fact-extractors.md`.
- **A third store tier holds those answers**, evicted by its own ledger with a default budget of 256 MB. A run whose stored answers are evicted mid-run recomputes and answers.
- **`reduce.*` work counters** (`VAT_WORK_COUNTERS`) report configs served, recomputed and why, and the recorded calls validated.
- **`@vibe-agent-toolkit/utils/recorded-calls`** is a published recorder: record what one computation asked and what it was told, and keep its result while every recorded answer still holds. `foldsCase` and `contentAnswer` ship on `./fs` beside it.
