### Breaking

- **`walkLinkGraph` (`@vibe-agent-toolkit/agent-skills`) requires `faultSide`** (library only), a
  function giving the side a filesystem fault belongs to. It is called only when the walk fails, and
  the walk then throws a classified fault instead of a raw errno. The skill inventory
  (`@vibe-agent-toolkit/claude-marketplace`) records a `parseErrors` row when the path is absent,
  refused or of the wrong type, and throws the classified fault for any other, such as a failing device.

### Fixed

- **`vat inventory` warns `SCAN_PATH_UNREADABLE` when a skill's links could not be walked** because
  the OS refused a path, and when it refused a marketplace's declared plugin directory. Both were
  rows in `parseErrors` with no warning.

### Added

- **ESLint rule `io-shape` (`@vibe-agent-toolkit/utils/eslint`)**, not in the recommended set: a
  purpose passed to `outside.*` or to `fetch` from `@vibe-agent-toolkit/utils/net`, and the module
  named by `import()`, `require()` or `import.meta.resolve()`, must be a string literal.
- **`currentDirectory()` (`@vibe-agent-toolkit/utils/io`)**, and four names in `ENV_NAMES`:
  `ANTHROPIC_AUTH_TOKEN`, `VAT_BIN`, `VAT_LINKAUTH_ALLOW_COMMAND` and `VAT_ROOT_DIR`.
