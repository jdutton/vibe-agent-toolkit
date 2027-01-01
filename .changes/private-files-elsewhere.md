### Fixed

- **The resource compiler compiled the text of a file git ignores, or of one outside the project,** when a symbolic link led
  to it: `compile`, `generate-types` and the transformer. After upgrading, delete the compiled output and compile again. If a
  package you published was compiled through such a link, replace any password, key or token in it.
- **`vat claude org skills install` and `versions add` uploaded files git ignores,** such as a `.env` beside `SKILL.md`. Replace
  what was in one you uploaded: deleting the skill does not take it back.
- **`copyResources` copied an excluded file** under the name of a link to it.
- **`vat audit` and `vat inventory` quoted a private file that does not parse,** where a skill's `SKILL.md` or a plugin's
  `plugin.json`, `marketplace.json`, `hooks.json` or `.mcp.json` was a link to it. The message now says only that it does
  not parse, with the line and column where the parser gives them. Every other command that reports such a file says the same. A
  file that is in no project, and is reached through a link in no project, is still quoted.
- **`vat skills package` printed what it found in a private document** that a skill's document link led to through a symbolic
  link. It now says only that the document may not ship.
- **`vat claude plugin build` and `vat ard emit` took a version from a `package.json` that is a link to a private file.** It is
  refused.
- **A YAML tag VAT does not know, or a key that is a list, printed a warning with the line of the file it was on.** Nothing is
  printed.
- **`vat claude org skills install` and `versions add` uploaded the `.git` file of a submodule or a worktree, and every `.DS_Store`.**
  Both are left out, and the packaged-size check does not count them. From a ZIP, which is refused when it holds a `.git`, every
  `.DS_Store` is left out too, and `vat skills install` and `vat claude plugin install` do not install one. A ZIP that holds a
  file named `evals` or `node_modules` is no longer refused: only a folder of that name is.
- **`copyResources` did not exclude what `exclude` names as `./private.md` or `priv/`.** They are `private.md` and `priv`.
- **In a package of an npm or Bun workspace that has its own install of VAT, `vat` ran the one at the workspace's root.** It looks
  from the package up. An `@vibe-agent-toolkit/cli` that a folder above depends on directly still goes before a
  `vibe-agent-toolkit` in the package.
- **A link with `%00` in it ended the run with `INTERNAL_ERROR`.** It is reported as a link whose target is not found.

### Breaking

- **The resource compiler refuses a document or an import that a symbolic link leads to, when git ignores the file or it is outside
  the project.** That includes an import from a package pnpm or `npm link` installed. Have your build copy the file into the
  project, and name the copy. In no repository, as in a container, a package beside the importing one compiles where a folder
  above declares the workspace: `workspaces` in its `package.json`, or `packages` in a `pnpm-workspace.yaml`.
- **A path through a link that stands in a repository is judged by that repository.** Where your home folder is a repository and
  you reach a project by a link in it, `vat skills package`, the resource compiler and a skill upload refuse the files: they are
  outside that repository. Give the real path.
- **`findNodeWorkspaceRoot` of `@vibe-agent-toolkit/utils/io` also finds a folder whose `pnpm-workspace.yaml` lists `packages`.**
- **`@vibe-agent-toolkit/agent-skills` exports `isNeverUploaded(name, isFolder)` in place of `NEVER_UPLOADED_DIR_NAMES`.**
- **`parseFrontmatter` of `@vibe-agent-toolkit/agent-skills` takes a third argument, the absolute path of the file the text came from,**
  or `undefined` for a text that is no file. It decides what a message may quote.
- **`generateModuleReplacement` of `@vibe-agent-toolkit/resource-compiler/transformer` takes a third argument, the absolute path of the
  file that does the import.** It throws for a document that may not ship.
- **`vat claude org skills install` and `versions add` refuse a folder that holds a file git ignores,** and a folder that is a link to a
  private one. Run `vat skills build` and upload `dist/skills/<name>`, or take the file out.
