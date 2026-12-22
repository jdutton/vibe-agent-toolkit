### Fixed

- **`vat corpus scan` overwrote `vibe-agent-toolkit.config.yaml` in a local source whose seed entry
  has a `validation:` block.** A source is no longer written. Restore a config an earlier scan
  replaced from version control.
- **A `vat corpus scan` seed entry's `validation:` block never took effect, and with `--with-review`
  every review of that entry failed.** It now replaces each skill's own `validation:`, and nothing
  else in the source's config, so an entry that has one may report different findings. A block naming
  an unknown code makes its entry `unloadable`.
- **`OpenAIEmbeddingProvider` always said "OpenAI SDK not installed" under Node, installed or not.**
  Any other failure to load it now reports its own cause. Both surface on the first `embed` or
  `embedBatch`, no longer from the constructor: move a `try` around `new` to cover the first call.
- **`vat audit --user` missed `SKILL_MISCONFIGURED_LOCATION` when `CLAUDE_CONFIG_DIR` is set.**
  Re-run it there: a skill placed directly under `plugins/`, which Claude Code ignores, is now an error.
- **`vat skill review` reported links inside a repository as `LINK_OUTSIDE_PROJECT` when run from a
  directory above it and no VAT config was present.** The root found for one directory was reused for
  others it does not govern. A failure of this kind goes away; drop any `allow` entry added for it.
