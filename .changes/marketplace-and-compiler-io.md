### Breaking

- **`vat-compile-resources compile` and `generate-types` fail on a directory they cannot list**, naming it. Its
  files were left out without a word. Make it readable, or narrow the pattern.
- **An import of a markdown file through a tsconfig `paths` alias is no longer resolved** by the compiler's
  transformer and editor plugin, which marks it `Cannot find markdown file`. Import it by a relative path or from its
  package.
- **An import of a package's markdown is looked for in the nearest installed copy of that package only.** One further
  up the tree was used when the nearest lacked the file. Update the nearest copy, or remove it.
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
  matches, one in a new directory included. It says when the input directory is not there, and names, once, a directory
  it cannot read.
- **`vat-compile-resources watch` looks for changes about once a second**, less often on a very large tree, instead of
  using the system's file watching. A change made and undone between two looks is not seen, nor one that leaves a file's
  size, times and identity as they were.
- **`vat-compile-resources watch` ends of the signal that stops it**, so Ctrl-C gives exit code 130 where it gave 0. On
  Windows it is still 0.
- **The compiler's transformer fails on an import from a package whose `package.json` is broken**, or when the
  importing file's own is, naming it. The document was inlined all the same. Fix or reinstall the package.
- **`vat-compile-resources compile` and `generate-types` list files in the same order on every system.**
- **`vat audit settings --show-paths` calls a settings file readable only when it can be read.** One that Windows
  denies or another program locks was reported as readable, and so was a directory (`EISDIR`). A device or a named pipe is not opened: `readable` is
  `undetermined`, with `EFTYPE`.
- **`vat audit` reports a plugin's `hooks.json` link it cannot follow as unchecked**, where it took a
  looping link for no hooks. A `hooks.json` that is a directory, a named pipe or a
  device is unchecked too, and no longer counts as hooks. Nor does `Hooks.json` on a disk that ignores case.
- **`vat audit --compat --settings` reports a `SKILL.md` that is a directory, a named pipe or a device as unchecked.**
  The plugin was called compatible without a word of it.
- **`vat audit` no longer reports that a plugin's hooks conflict with your settings when it may not list the plugin's
  directory.** Make the directory readable.
- **`@vibe-agent-toolkit/resource-compiler` no longer depends on `chokidar` and `glob`.** Install them yourself if
  you relied on getting them from it.

### Added

- **`@vibe-agent-toolkit/utils/io`: `entryPresentIn`**, whether a name leads to something in a directory.

### Fixed

- **An import of a package's markdown (`import * as Doc from 'pkg/doc.md'`) inlined the text of `doc.md.d.ts` when the
  package ships one.** It now inlines the document: the one the package's `exports` map the path to (`import` before
  `require`), or the file at that path when they do not map it. Compile again.
- **`vat-compile-resources compile`, `generate-types` and `watch` found nothing in an input directory that is itself a
  link, and reported success**, unless the pattern named its files without a leading `**`. They take its files.
- **An import of a package's own markdown by its own name was not taken from the package's `exports`.** As in Node, the
  `exports` of the package the importing file is in now answer first, before an installed copy of that name.
- **`vat audit` waited for ever on a named pipe in place of a plugin's `plugin.json`, `marketplace.json`,
  `hooks/hooks.json` or `.mcp.json`**, and `vat audit --compat` on one in place of a `marketplace.json` in a directory
  above the plugin. It reports a file it could not read (`EFTYPE`). In a directory with both manifests, a
  `marketplace.json` it cannot read leaves the plugin there unchecked, and the audit fails.
- **`vat audit settings` and `vat audit --compat --settings` waited for ever on a named pipe in place of a settings file
  of the project or the user.** They fail, naming it (`EFTYPE`). The file you give to `--settings` may still be a pipe.
- **`vat audit` ended in an internal error on a `plugin.json` or `marketplace.json` that holds only `null`**, and
  `vat audit --compat` on such a `hooks/hooks.json` or `.mcp.json`. It says the file has the wrong shape.
- **`vat-compile-resources compile` failed (`ENOENT`) on every file of an absolute pattern that leads outside the input's
  top-level folder.** It compiles them, each into its whole path beneath the output directory. Windows still
  refuses that path, with its drive letter in the middle.
- **The compiler lost the frontmatter of a markdown file that starts with a byte-order mark**, and took it for text.
  Compile again.
- **Go to definition on a markdown import's path opened the generated `.md.d.ts` file.** It opens the document.
