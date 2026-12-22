### Breaking

- **`new OpenAIEmbeddingProvider()` no longer throws when the `openai` package or the API key is
  missing.** The first `embed` or `embedBatch` rejects instead: move a `try` around `new` to cover it.
  `indexResources` does not reject, so check its `result.errors`.

### Fixed

- **`vat corpus scan` overwrote `vibe-agent-toolkit.config.yaml` in a local source whose seed entry
  has a `validation:` block.** A source is no longer written. Restore a config an earlier scan
  replaced from version control.
- **A `vat corpus scan` seed entry's `validation:` block never took effect, and with `--with-review`
  every review of that entry failed.** It now replaces every `validation:` in the source's config, for
  skill, plugin and marketplace findings alike, and nothing else in it. A block naming an unknown code
  makes its entry `unloadable`.
- **`vat corpus scan` could report a source differently from `vat audit`.** The source's own severities
  now reach its plugin and marketplace findings, and a config that cannot be loaded is a
  `SCAN_PATH_UNREADABLE` finding, so an entry's counts may change.
- **`vat corpus scan --with-review` recorded a defect in VAT as one skill's failed review and exited 0.**
  It now exits 2. Warnings VAT raises while reviewing go to the scan's stderr, not `<name>-review.md`.
- **`OpenAIEmbeddingProvider` always said "OpenAI SDK not installed" under Node, installed or not.**
  Any other failure to load it now reports its own cause, and a later call tries again.
- **Indexing a changed document whose embedding failed removed it from the RAG index.** Its old chunks
  and record now stay until a run can replace them. Re-run `vat rag index` to restore a document lost this way.
- **`vat audit --user` missed `SKILL_MISCONFIGURED_LOCATION` when `CLAUDE_CONFIG_DIR` is set.**
  Re-run it there: a skill placed directly under `plugins/`, which Claude Code ignores, is now an error.
- **`vat skill review` and `vat corpus scan --with-review` reported links inside a repository as
  `LINK_OUTSIDE_PROJECT` when run from a directory above it and no VAT config was present.** Such a
  link now passes, or reports what is really wrong with it: `LINK_TO_GITIGNORED_FILE` or
  `LINK_MISSING_TARGET`. Locations become relative to the repository, and file and line counts change.
  Drop any `allow` entry added for the old code.
- **A git repository at the filesystem root (`/.git`, as in some containers) was not found by
  `gitFindRoot`, though `findProjectRoot` found it.** Both now do, as git does, so verbs run in such a
  repository now apply its `.gitignore`.
- **A project, scan or repository at the filesystem root (`/`, or a drive root) was treated as holding
  nothing.** Its links read as outside the project; `vat audit` ignored its `resources.exclude`, and in
  a git repository a bare directory given to `--exclude`; and a git repository's resource projection
  was empty. A link to a file shipped by a `files:` glob whose first segment is a wildcard was not
  matched to its destination; the copy itself worked. Expect false `LINK_OUTSIDE_PROJECT` findings to
  go away and findings that were missing before to appear.
