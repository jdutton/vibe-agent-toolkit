### Breaking

- **`vat-compile-resources compile` and `generate-types` fail on a directory they cannot list**, naming it. Its
  files were left out without a word. Make it readable, or narrow the pattern.
- **An import of a markdown file through a tsconfig `paths` alias is no longer resolved** by the compiler's
  transformer and editor plugin. Import it by a relative path or from its package.
- **`createDefaultCompilerOptions`, `TransformerOptions.compilerOptions` and `CompileOptions.watch`
  (`@vibe-agent-toolkit/resource-compiler`) are removed**, and `resolveMarkdownPath` takes no compiler options
  (library only). Drop the argument.
- **`getMarkdownResource(filePath, within)` (`@vibe-agent-toolkit/resource-compiler/language-service`) reads the file
  itself** (library only): drop the loader, and pass the directory of the file that imports it. It throws for a file
  that is not there. `loadMarkdownResource` is removed, being the same thing; import `resolveMarkdownPath` from
  `@vibe-agent-toolkit/resource-compiler/transformer`.
- **`probePathAccess` (`@vibe-agent-toolkit/claude-marketplace`) requires a second argument** (library only):
  `'claudeSettings'` for Claude's own managed or user file, `'operatorPath'` for any other.
- **`extractClaudePluginInventory` and `extractClaudeMarketplaceInventory` (`@vibe-agent-toolkit/claude-marketplace`)
  require the option `purpose`** (library only): `'claudeSettings'` for what Claude installed, `'operatorPath'` for any
  other directory.
- **`matchesPathRule`, `matchesPermissionRule`, `matchesAllowRule`, `matchesDenyRule` and
  `ruleConstrainsDeclaration` (`@vibe-agent-toolkit/claude-marketplace`) require `cwd`** (library only). Pass
  `process.cwd()` for what they did without it.

### Changed

- **`vat-compile-resources watch` compiles only the files that changed**, and watches exactly the files `compile`
  matches, one in a new directory included. An input directory that does not exist yet is waited for.
- **`vat-compile-resources watch` says what it cannot see**: a match that leads to a file outside the input directory
  or the pattern, and, once each, a directory it cannot read or watch. It goes on compiling the rest.
- **The compiler's transformer fails on an import from a package whose `package.json` is broken**, naming it. The import
  was left in the output as it was. Fix or reinstall the package.
- **`vat-compile-resources compile` and `generate-types` list files in the same order on every system.**
- **`vat audit settings --show-paths` calls a settings file readable only when it opens.** One that Windows denies
  or another program locks was reported as readable. A device or a named pipe is not opened: `readable` is
  `undetermined`, with `EFTYPE`.
- **`vat audit` reports a plugin's `hooks.json` link it cannot follow as unchecked** and still compares the plugin's
  skills with your settings, where it gave up on the whole plugin. A directory of that name no longer counts as
  hooks, nor does `Hooks.json` on a disk that ignores case.
- **`vat audit` no longer reports that a plugin's hooks conflict with your settings when it may not list the plugin's
  directory.** Make the directory readable.
- **`@vibe-agent-toolkit/resource-compiler` no longer depends on `chokidar` and `glob`.** Install them yourself if
  you relied on getting them from it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `watchDirectories`**, which says when something you care about under a directory
  may have changed, and `entryPresentIn`, whether a name leads to something in a directory.
- **`@vibe-agent-toolkit/utils/expand`: `filePatternReach`**, whether a path or anything beneath it could match a file
  pattern.

### Fixed

- **An import of a package's markdown (`import * as Doc from 'pkg/doc.md'`) inlined the text of `doc.md.d.ts` when the
  package ships one.** It now inlines the document, wherever the package's `exports` map the path to.
  Compile again.
- **Go to definition on a markdown import's path opened the generated `.md.d.ts` file.** It opens the document.
