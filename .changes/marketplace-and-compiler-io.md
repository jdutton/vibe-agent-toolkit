### Breaking

- **`vat-compile-resources compile` and `generate-types` fail on a directory they cannot list**, naming it. Its
  files were left out without a word. Make it readable, or narrow the pattern.
- **An import of a markdown file through a tsconfig `paths` alias is no longer resolved** by the compiler's
  transformer and editor plugin. Import it by a relative path or from its package.
- **`createDefaultCompilerOptions`, `TransformerOptions.compilerOptions` and `CompileOptions.watch`
  (`@vibe-agent-toolkit/resource-compiler`) are removed**, and `resolveMarkdownPath` takes no compiler options
  (library only). Drop the argument.
- **The loader you pass to `getMarkdownResource` (`@vibe-agent-toolkit/resource-compiler`) must also return the
  file's text as `source`** (library only).
- **`matchesPathRule`, `matchesPermissionRule`, `matchesAllowRule`, `matchesDenyRule` and
  `ruleConstrainsDeclaration` (`@vibe-agent-toolkit/claude-marketplace`) require `cwd`** (library only). Pass
  `process.cwd()` for what they did without it.

### Changed

- **`vat-compile-resources watch` compiles only the files that changed**, and watches exactly the files `compile`
  matches. A matched link that leads out of the input directory is named at the start: a change to its target
  is seen only when something in the input directory changes too.
- **`vat-compile-resources compile` and `generate-types` list files in the same order on every system.**
- **`vat audit settings --show-paths` calls a settings file readable only when it opens.** One that Windows denies
  or another program locks was reported as readable.
- **`vat audit` reports a plugin's `hooks.json` link it cannot follow as unchecked** and still compares the plugin's
  skills with your settings, where it gave up on the whole plugin. A directory of that name no longer counts as hooks.
- **`@vibe-agent-toolkit/resource-compiler` no longer depends on `chokidar` and `glob`.** Install them yourself if
  you relied on getting them from it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `watchDirectories`**, which says when something under a directory may have
  changed.

### Fixed

- **An import of a package's markdown (`import * as Doc from 'pkg/doc.md'`) inlined the text of `doc.md.d.ts` when the
  package ships one.** It now inlines the document. Compile again.
