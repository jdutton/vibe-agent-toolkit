### Breaking

- **`walkLinkGraph` (`@vibe-agent-toolkit/agent-skills`) requires `faultSide`** (library only), a
  function giving the side a filesystem fault belongs to. It is called only when the walk fails, and
  the walk then throws a classified fault instead of a raw errno; the skill inventory now does too.

### Added

- **ESLint rule `io-shape` (`@vibe-agent-toolkit/utils/eslint`)**, not in the recommended set: a
  purpose passed to `outside.*`, and the module named by `import()`, `require()` or
  `import.meta.resolve()`, must be a string literal.
