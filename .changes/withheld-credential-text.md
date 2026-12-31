### Breaking

- **No text of a listed file is stored any more,** but for the settings `data` keeps of an `.npmrc` or a `.yarnrc.yml`. The list is that of
  credentials files (`.env`, `.env.*`, `.npmrc`, `.ssh/**` and the rest, in `docs/validation-codes.md` under `DATA_CREDENTIAL_FILE_NOT_ROUTED`). Pieces of it could be, in the projection store, in the parse cache
  (by `vat audit`, `skills build`, `okf validate` and others) and in a RAG index. **To remove what is already there, run `vat cache clear`,
  delete any CI cache of the VAT cache folder, and run `vat rag clear` for each RAG database (`.rag-db`), then `vat rag index`.**
- **Every listed file a command would have read as a document, a data file or a script, and leaves unread, is named in its report.** A Markdown or
  HTML document is a `DOCUMENT_WITHHELD` warning of `vat resources validate`, `scan` and `check`, `vat audit` and the commands that check or
  package a skill that links it; a script (`.env.js`) is a `TS_CREDENTIAL_FILE_NOT_ROUTED` warning of `vat resources check`; a data file
  is a `DATA_CREDENTIAL_FILE_NOT_ROUTED` one, as before. None fails a run,
  but for `vat skill review --strict`, which exits 1 on any warning: waive it there with `validation.allow.DOCUMENT_WITHHELD` in that skill's config.
  Otherwise rename the file, exclude it, or allow the one path. A listed file no parser reads (a `.env`, a `.pem`) is not named.
- **Limit:** where a listed file is itself the config, settings, manifest or `SKILL.md` a command works on (reached through a link, or because
  the project lies in a folder like `.ssh`), what VAT says about it can include names and values from it.
- **No parser's message about such a file quotes it:** a listed JSON or YAML file that does not parse is only said not to, in every command,
  because the parser's own message can quote it. A listed file is no longer read as a schema either (`dataSchema`, `frontmatterSchema`,
  `--frontmatter-schema`, a `$ref`): the run says so. Rename it. `vat audit settings --file` and `vat corpus scan` refuse one they are given
  (`USAGE_INVALID`).
- **A `.yarnrc.yml` whose root is not a map is a `DATA_PARSE_ERROR`,** and stores no value. `data__nodes.tag` is empty for a `.yarnrc.yml`.
- **VAT no longer looks inside those files**, a `.env.md` or a `.ssh/notes.md` included, so these are no longer reported for one:
  `LINK_BROKEN_FILE`, `LINK_MISSING_TARGET`, `LINK_UNRESOLVED_REFERENCE`, `MALFORMED_HTML` and a frontmatter schema's findings inside it,
  `LINK_BROKEN_ANCHOR` for a link into it, what `vat audit` and `vat skills validate` find inside one a skill links, and an unresolved `@`
  import it holds. A link to one is still checked for existence. To have such a document checked, rename it, or move it out of the listed folder.
- **A skill that bundles such a document bundles it as it is:** its links are not followed or rewritten, what only it links is not bundled,
  and the check and the build each warn. A relative link the bundle breaks fails the build with `PACKAGED_BROKEN_LINK`, whose fix
  is to rename or move the file. A skill whose own `SKILL.md` lies in such a folder is packaged the same way.
  The finding gives the line of the link, and not where it leads.
  A bundled copy whose new name is not on the list (`.ssh/notes.md` becomes `resources/notes.md`) is read, and stored, as any document by
  whatever reads the bundle: `vat verify`, `vat audit --user`, `vat claude marketplace validate`, and `vat build` itself when git does not
  ignore `dist/`. Keep such a file out of a skill.
- **A symbolic link counts as what it leads to, and by its own name:** `linked.md` that leads to `.ssh/notes.md` is not read, nor is a
  `.env.md` that leads to `plain.md`.
- **`vat audit --compat` reads no such file either,** scripts, hooks and MCP settings included: each is a `COMPAT_NOT_CHECKED` warning whose fix
  is to rename or move it. A `SKILL.md`, an agent or a command is still read, because Claude Code reads it.
- **`vat okf validate` still judges every document of a bundle,** and stores nothing of a listed one. Its findings for one name the rule and
  the line, and no longer quote what the document says.
- **`vat rag index` leaves such a document out:** a `RAG_DOCUMENT_WITHHELD` warning names it, and `resourcesWithheld` counts them.
- **`vat claude context` charges such a memory file by its size only:** what it imports is no longer charged, and a rule's `paths:` list in
  one is not seen, so the rule counts as loaded at launch.
  Its row says it was not read (`isUnread`).
- **SQL over those files answers less:** `blob_references`, `blob_sections`, `ts__*` and the other relations of a file's text have no rows
  for one, its `contentKey` starts `withheld.`, and an import of a `.env.js` resolves but what that script imports is not followed.
  `blob_conditions` has a `BLOB_TEXT_WITHHELD` row for each, which is not a finding.
- **Library:** a read, a key and a parse take the router's decision for the file (`decidePath`, `decideMarkdown` and the others of
  `@vibe-agent-toolkit/resources`) where they took a path and a parser kind: `parseFileCached`, `parseContentCached`, `readContentForParse`,
  `keyContent` and `RunContentCache`. For text you hold, pass `keyContent(text, decideMarkdown(path))`. `readContentWithKey` and
  `readKeyedContent` take the decision too; `parseFrontmatter`, `detectorFrontmatter` and `declaredSkillNameIn` take content that carries
  its key. `parseRoutingFor` takes the run's root, or `undefined`, as a third argument, and `createCollectionMimeResolver` as a second.
  `parserKindForResolvedPath` takes where the file lies as a fourth: `'look'`, unless a crawl said. An `EnumeratedPath` carries that as `place`.
  `parseEvalSuite` takes the suite's path as a second argument. `quotableParserError(error, path)` is new.
  A `WholeRowSet` says whether it `keepsText`; `validateSkillForPackaging` takes `'source'` or the packager's output; `IndexResult` has
  `resourcesWithheld`.
