### Breaking

- **`vat-compile-resources watch` is removed**: run `compile` from a file watcher.
- **`vat-compile-resources compile` and `generate-types` fail on a directory they cannot list**, naming it. Its
  files were left out without a word. Make it readable, or narrow the pattern.
- **An import of a markdown file through a tsconfig `paths` alias or `baseUrl` is no longer resolved** by the
  compiler's transformer and editor plugin. Import it by a relative path or from its package.
- **A package's document that its `exports` close, or map to another path, is no longer inlined from the path you wrote.**
  Import it by a path the package exports.
- **An import of a package's markdown is looked for in the nearest installed copy of that package only.** One further
  up the tree was used when the nearest lacked the file. Update the nearest copy, or remove it.
- **`getSettingsFileFields` (`@vibe-agent-toolkit/claude-marketplace`) is removed** (library only): `validateSettingsFile`
  returns the same as `fields`, from its one read.
- **`enhanceDefinitions` (`@vibe-agent-toolkit/resource-compiler/language-service`) is now `markdownDefinition`** (library
  only). It returns `{ definitions, textSpan }`, or `undefined` where TypeScript's own answer stands.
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

- **The compiler's transformer fails on an import from a package whose `package.json` is broken**, or when the
  importing file's own is, naming it. The document was inlined all the same. Fix or reinstall the package.
- **`vat-compile-resources compile` and `generate-types` list files in the same order on every system.**
- **The compiler's transformer always prints a markdown import it cannot find**, with the file it is in. It did so only
  with `verbose`. The import stays as you wrote it, so the program fails when it runs: correct the path.
- **`vat audit settings --show-paths` calls a settings file readable only when it can be read.** One that Windows
  denies or another program locks was reported as readable, and so was a directory (`EISDIR`). A named pipe is opened
  without waiting, then refused: `readable` is `undetermined`, with `EFTYPE`.
- **`vat audit --compat` reports as unchecked a script, a markdown file, a hooks file or an `.mcp.json` that is a directory
  or a named pipe.** It passed over a directory, and waited for ever on a pipe it had to read.
- **`vat audit --compat --settings` no longer takes a `hooks.json` in the plugin's own directory for hooks when it is a
  directory**, nor a `Hooks.json` on a disk that ignores case.
- **`vat audit` of a directory with several plugins reports the files a plugin declares that are not there**, and what else
  an audit of that plugin alone reports. It may report more than before: correct the plugin's `plugin.json`.
- **`vat audit` of a marketplace that is also a skill or a plugin audits the other plugins it holds too**, and one whose
  plugin is itself (`"./"`) audits that plugin's files with or without a `plugin.json`.
- **`@vibe-agent-toolkit/resource-compiler` no longer depends on `chokidar` and `glob`.** Install them yourself if
  you relied on getting them from it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `entryPresentIn`**, whether a name leads to something in a directory.

### Fixed

- **`vat audit` did not report a `hooks/hooks.json` or `.mcp.json` it could not parse when the plugin's directory also
  holds a `SKILL.md` or a `marketplace.json`.** It reports each such file, once.
- **The compiler's editor plugin never loaded in an editor** (`Could not resolve JS module`). Set up as its README says, it
  loads.
- **An import of a package's markdown (`import * as Doc from 'pkg/doc.md'`) inlined the text of `doc.md.d.ts` when the
  package ships one.** It now inlines the document: the one the package's `exports` map the path to (`import` before
  `require`), or the file at that path when they do not map it. Compile again.
- **`vat-compile-resources compile` and `generate-types` found nothing in an input directory that is itself a
  link, and reported success**, unless the pattern named its files without a leading `**`. They take its files.
- **An import of a package's own markdown by its own name was not taken from the package's `exports`.** As in Node, the
  `exports` of the package the importing file is in now answer first, before an installed copy of that name.
- **`vat audit` waited for ever on a named pipe in place of a plugin's `plugin.json`, `marketplace.json`,
  `hooks/hooks.json` or `.mcp.json`**, and `vat audit --compat` on one in place of a `marketplace.json` in a directory
  above the plugin. It reports a file it could not read (`EFTYPE`). In a directory with both manifests, a
  `marketplace.json` it cannot read leaves the plugin there unchecked, and the audit fails.
- **`vat audit settings` and `vat audit --compat --settings` waited for ever on a named pipe in place of a settings file
  of the project or the user.** They fail, naming it (`EFTYPE`).
- **`vat-compile-resources compile` and `generate-types` waited for ever on a markdown file that is a named pipe.** They
  fail, naming it (`EFTYPE`), and take the other files.
- **`vat audit` ended in an internal error on a `plugin.json` or `marketplace.json` that holds only `null`**, and
  `vat audit --compat` on such a `hooks/hooks.json` or `.mcp.json`. It says the file has the wrong shape.
- **`vat-compile-resources compile` failed (`ENOENT`) on every file of an absolute pattern that leads outside the input's
  top-level folder.** It compiles them, each into its whole path beneath the output directory. Windows still
  refuses that path, with its drive letter in the middle.
- **The compiler lost the frontmatter of a markdown file that starts with a byte-order mark**, and took it for text.
  Compile again.
- **Go to definition on a markdown import's path opened the generated `.md.d.ts` file.** It opens the
  document, for the request editors send as well.
