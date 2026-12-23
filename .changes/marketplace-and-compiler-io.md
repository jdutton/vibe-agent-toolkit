### Breaking

- **`vat-compile-resources watch` is removed**: run `compile` from a file watcher.
- **`vat-compile-resources compile` and `generate-types` fail on a directory they cannot list**, naming it. Its
  files were left out without a word. Make it readable, or narrow the pattern.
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
  (library only). Drop the argument. A `paths` alias or `baseUrl` given in them no longer resolves a markdown import:
  import it by a relative path or from its package.
- **`getMarkdownResource(filePath, within)` (`@vibe-agent-toolkit/resource-compiler/language-service`) reads the file
  itself** (library only): drop the loader, and pass the directory of the file that imports it. It throws for a file
  that is not there. `loadMarkdownResource` is removed, being the same thing; import `resolveMarkdownPath` from
  `@vibe-agent-toolkit/resource-compiler/transformer`.
- **`getMarkdownPathFromExpression` (`@vibe-agent-toolkit/resource-compiler/language-service`) takes the program's type
  checker, not the source file** (library only): pass `program.getTypeChecker()`.
- **`probePathAccess` (`@vibe-agent-toolkit/claude-marketplace`) requires a second argument** (library only):
  `'claudeSettings'` for Claude's own managed or user file, `'operatorPath'` for any other.
- **`extractClaudePluginInventory` and `extractClaudeMarketplaceInventory` (`@vibe-agent-toolkit/claude-marketplace`)
  require the option `purpose`** (library only): `'claudeSettings'` for what Claude installed, `'operatorPath'` for any
  other directory.
- **`matchesPathRule` and `matchesPermissionRule` (`@vibe-agent-toolkit/claude-marketplace`) require `cwd`**
  (library only). Pass `process.cwd()` for what they did without it. The new `matchesAllowRule`, `matchesDenyRule` and
  `ruleConstrainsDeclaration` take it too.

### Changed

- **The compiler's transformer fails on an import from a package whose `package.json` is broken**, or when the
  importing file's own is, naming it. The document was inlined all the same. Fix or reinstall the package.
- **`vat-compile-resources compile` and `generate-types` list files in the same order on every system.**
- **The compiler's transformer always prints a markdown import it cannot find**, with the file it is in. It did so only
  with `verbose`. The import stays as you wrote it, so the program fails when it runs: correct the path. An
  `import type` of a markdown file is now left alone, since nothing of it runs.
- **`vat audit settings --show-paths` calls a settings file readable only when it can be read.** One that Windows
  denies or another program locks was reported as readable, and so was a directory (`EISDIR`). A named pipe is opened
  without waiting, then refused: `readable` is `undetermined`, with `EFTYPE`.
- **`vat audit --compat` reports as unchecked a script, a markdown file, a hooks file or an `.mcp.json` that is a directory
  or a named pipe.** It passed over a directory, and waited for ever on a pipe it had to read.
- **`vat audit --compat --settings` no longer takes a `hooks.json` in the plugin's own directory for hooks when it is a
  directory**, nor a `Hooks.json` on a disk that ignores case.
- **`vat audit --compat` of a directory with a `SKILL.md`, a `plugin.json` and a `marketplace.json` shows the plugin's
  compatibility and settings blocks once**, on its `claude-plugin` entry. The `marketplace` entry repeated them: read
  them from the plugin's.
- **`vat audit` of a marketplace that is its own plugin (`"./"`, with a `plugin.json`) audits that plugin too**: its
  manifest, its skills and the files it declares.
- **`vat audit` of a marketplace no longer says that a plugin's directory does not exist when the system refuses to show
  it** (`MARKETPLACE_PLUGIN_SOURCE_MISSING`, an error). It says it could not look (`SCAN_PATH_UNREADABLE`, a warning).
- **`vat inventory` of a marketplace reports each plugin whose directory the system refuses to show**, at the plugin's own
  path (`SCAN_PATH_UNREADABLE`, a warning). It listed the plugin with `exists: false` and said nothing.
- **`@vibe-agent-toolkit/resource-compiler` no longer depends on `chokidar` and `glob`.** Install them yourself if
  you relied on getting them from it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `entryPresentIn`**, whether a name leads to something in a directory.

### Fixed

- **`vat audit` did not report a `hooks/hooks.json` or `.mcp.json` it could not parse when the plugin's directory also
  holds a `SKILL.md` or a `marketplace.json`.** It reports each such file, once.
- **The compiler's editor plugin never loaded in an editor** (`Could not resolve JS module`). It loads in an editor that
  runs the project's own TypeScript. VS Code runs its own until you choose "TypeScript: Select TypeScript Version", then
  "Use Workspace Version".
- **An import of a package's markdown (`import * as Doc from 'pkg/doc.md'`) inlined the text of `doc.md.d.ts` when the
  package ships one.** It now inlines the document: the one the package's `exports` map the path to (`import` before
  `require`), or the file at that path when they do not map it. An import they map to anything but a `.md` file stays as
  you wrote it. Compile again.
- **`vat-compile-resources compile` and `generate-types` found nothing in an input directory that is itself a
  link, and reported success**, unless the pattern named its files without a leading `**`. They take its files.
- **An import of a package's own markdown by its own name was not taken from the package's `exports`.** As in Node, the
  `exports` of the package the importing file is in now answer first, before an installed copy of that name.
- **`vat audit` waited for ever on a named pipe in place of a plugin's `plugin.json`, `marketplace.json`,
  `hooks/hooks.json` or `.mcp.json`**, and `vat audit --compat` on one in place of a `marketplace.json` in a directory
  above the plugin. It reports a file it could not read (`EFTYPE`). A piped `plugin.json` or `marketplace.json` is
  reported where you audit its own directory, or the marketplace that names the plugin; an audit of a directory further
  up passes over it. In a directory with both manifests, a `marketplace.json` it cannot read leaves the plugin there
  unchecked, and is an error.
- **`vat audit settings` and `vat audit --compat --settings` waited for ever on a named pipe in place of a settings file
  of the project or the user.** They fail, naming it (`EFTYPE`).
- **`vat-compile-resources compile` and `generate-types` waited for ever on a markdown file that is a named pipe.** They
  fail, naming it (`EFTYPE`), and take the other files.
- **`vat audit` ended in an internal error on a `plugin.json` or `marketplace.json` that holds only `null`.** It says the
  file has the wrong shape. `vat inventory` ended so too: it lists the manifest under `parseErrors`, as it does one that
  is not JSON, and stays `ok`.
- **`vat inventory` waited for ever on a named pipe in place of a plugin's `plugin.json`, `hooks/hooks.json` or
  `.mcp.json`, or a `marketplace.json`.** It reports a file it could not read (`EFTYPE`).
- **`vat claude marketplace validate` waited for ever on a named pipe in place of a `marketplace.json` or a plugin's
  `plugin.json`.** It reports the same, and exits 1.
- **`vat audit --compat` left out the plugin's compatibility block, without a word, for a `hooks/hooks.json` or `.mcp.json`
  that holds only `null`.** It reports the file as unchecked (`COMPAT_NOT_CHECKED`).
- **`vat-compile-resources compile` failed (`ENOENT`) on every file of an absolute pattern that leads outside the input's
  top-level folder.** It compiles them, each into its whole path beneath the output directory. Windows still
  refuses that path, with its drive letter in the middle.
- **The compiler lost the frontmatter of a markdown file that starts with a byte-order mark**, and took it for text.
  Compile again.
- **Go to definition on a markdown import's path opened the generated `.md.d.ts` file.** It opens the
  document, for the request editors send as well.
