### Breaking

- **`vibe-agent-toolkit` resolves only `/authoring`, `/testing` and `/package.json`.** Code that imported or resolved
  `vibe-agent-toolkit/bin/vat` must run the `vat` command instead (`npx vat`, `node_modules/.bin/vat`); running the
  file by its path, `node ./node_modules/vibe-agent-toolkit/bin/vat`, still works. The README no longer resolves.
- **`vibe-agent-toolkit` installs `typescript` 6.0.3**, 24 MB on disk, and `@types/mdast`, also where no map is written: the types a map is
  written against come from them.

### Added

- **Rules of your own over what files hold.** `vat resources check` and `query` can read rows that your project makes, so a script
  that walks the tree can become a check. Which of these a rule needs, their limits and rules to copy are in `packages/cli/docs/resources.md`:
  - **Text search:** a map with `module: vat:text-search` gives the line and column of every match of the patterns you name, with no code.
  - **Maps** (`resources.maps`): a TypeScript module of yours turns one file into rows. It is given the text, or the file parsed: JSON, JSON Lines, YAML, TypeScript, JavaScript, or
    Markdown with its fenced blocks. Rows are stored, so a later run maps only what changed. `resources.unmapped` keeps files from every map.
  - **Reduces** (`resources.reduces`): a module turns rows that SQL selects into rows, for a rule that follows a chain through many files. It runs on every run that reaches it.
  - **`vibe-agent-toolkit/authoring`** has `defineMap`, `defineReduce` and their types. **`vibe-agent-toolkit/testing`** tests each piece
    with your own config: `runMapOnText`, `runReduceOnRows`, and `runCheckOnFiles` for a whole check.
  - A module that cannot be used, or a map no file reaches, breaks the checks that read it, and only those. A file a map could not read fails the run, by name.
- **`vat resources check --check` may be given more than once,** and runs each check named.
- **Library: `@vibe-agent-toolkit/utils/yaml`** also exports what VAT uses of the YAML library, `parse` and `parseDocument` among
  it, with its regular expressions compiled before a text is read.

### Changed

- **Two `data` messages no longer quote the file:** a YAML alias that names no anchor, and a `%YAML` directive of another
  version, are named by line and column alone, because either could be a secret. Their codes are the same.
- **`VAT_DEBUG=1` and `--debug` no longer say on every run that output is blocking.** They say so only when a stream could not be
  made blocking, and its output may be cut. `describeStdioBlocking` (`@vibe-agent-toolkit/utils/process`) returns `undefined` when
  there is nothing to say.

### Fixed

- **`REGEXP` and `regexp()` answer a whole number:** 1 and 0 were 1.0 and 0.0 in SQL, which showed when an answer was made into text.
- **A `LIMIT` or `OFFSET` that is no whole number breaks the check that has it,** and the other checks run; it ended the whole run.
- **`ts__*` rows of a valid file could be wrong after another file overflowed the parser:** TypeScript keeps some of its state from
  one file to the next, so a file nested too deep for its thread could give a later one wrong rows or a false `TS_PARSE_ERROR`, or end
  the run. The thread is now ended after such a file. Wrong rows may be stored: if a run ever refused a script for its `stackMb`,
  run `vat cache clear`.
- **One file could end the whole run on Node 22:** a script with a comment where the parser's stack was almost full, some ten thousand `!` deep,
  or a Markdown file whose front matter nested some three thousand `[` around a word that is not Latin. The process died and named no file. The
  file is now refused by name and the others are read. A file of some 600 KB nested as deep can still do it.
- **A project inside a credentials folder had its secrets stored as `data` rows:** the rule missed `config.json` when the
  project itself lay in `.docker`, or `gh/hosts.yml` in `.config`. If yours does: rotate those tokens, delete its CI
  caches and run `vat cache clear`. Now a file is judged by its real path and by the path you give the
  command as its argument. Except on Windows, the name of a link reached by `cd` or `--cwd` is not seen: give the path as the argument where the command takes one, or
  exclude the file.
- **A project opened directly and through a link shares one cache:** the second no longer refuses its files with
  `BLOB_CONTENT_CHANGED`. `roots.path` is the real path: an absolute path in a file that goes by the link leads outside.
- **A project opened through a link to a folder below its repository's top ignored `.gitignore`:** validation and
  `vat audit` passed links to ignored files, and a plugin with such a `source` could ship them. Rebuild and check yours.
- **`data` refuses more credential files:** `*.env`, `.envrc`, `.dockercfg`, kubeconfig, Terraform state, `.htpasswd`,
  `application_default_credentials.json`, keys, certificates and `id_*` keys. Drop checks over them. If a glob routed
  one: rotate its secrets, delete its CI caches and run `vat cache clear`.
