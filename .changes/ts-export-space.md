### Added

- **`ts__exports.space`** says whether an export is a `type`, a `value` or `both`. It is null when the
  file's own syntax does not say (`export { x }`, a re-export, `export default x`,
  `module.exports = require('m')`): follow a null row, never read it as `value`. See `packages/cli/docs/resources.md`.
- **`ts__files.globalAugmentation`** is true for a file holding a `declare global` block at top level or
  directly in a `declare module 'm'` body, by syntax: read `moduleSyntax` too for one TypeScript accepts.
