### Added

- **Maps of your own:** name a module under `resources.maps`, and `vat resources check` and `query` read the rows it
  makes of each file: its text (`raw`), or a JSON, JSON Lines or YAML file parsed (`json`, `jsonc`, `jsonl`, `yaml`), with where each
  value is written, or a TypeScript or JavaScript file as TypeScript's own tree (`ts`, `tsx`, `dts`, `js`), with what a name
  in it refers to and whether it may be a global, or a Markdown file as its `mdast` tree (`markdown`), with its fenced blocks, each
  of which the map can have parsed as any of the data or script kinds. The rows are stored, so a later run maps only what changed. `resources.unmapped` keeps
  files from every map. See `packages/cli/docs/resources.md`.
- **Reduces of your own:** name a module under `resources.reduces`, with a SQL statement for each list of rows it asks for, and
  checks, queries and other reduces read the rows it gives. For a rule that follows a chain through many files. It runs
  whenever a check or a query reaches it; its rows are not stored.
- **Library: `vibe-agent-toolkit/authoring`** has `defineMap`, `defineReduce` and the types of what a module declares, receives and
  returns.
- **Library: `vibe-agent-toolkit/testing`** has a function for each piece: `runMapOnText` runs one configured map on a text,
  `runReduceOnRows` one reduce on rows, and `runCheckOnFiles` one check over files. The package's README has an example from
  file to finding.
- **`vat resources check --check` may be given more than once,** and runs each check named.
- **Text search:** a map with `module: vat:text-search` finds the patterns its `parameters` name, a table for each, with the
  line and column of every match and never its text.
- **Library: `@vibe-agent-toolkit/utils/yaml`** also exports what VAT uses of the YAML library, `parse` and `parseDocument` among
  it, with its regular expressions compiled before a text is read.

### Changed

- **A module that hangs as it loads ends the run with exit 2** when `--budget` is shorter than VAT's own limit on it; under a longer one only the checks that reach it break.
- **`vibe-agent-toolkit` installs `typescript` 6.0.3**, 24 MB on disk, also where no map is written: `vibe-agent-toolkit/authoring`
  takes from it the types of the trees a map is given. It installs `@types/mdast` for the tree of a Markdown file.
- **Two `data` messages no longer quote the file:** a YAML alias that names no anchor, and a `%YAML` directive of another
  version, are named by line and column alone, because either could be a secret. Their codes are the same.
- **`VAT_DEBUG=1` and `--debug` no longer say on every run that output is blocking.** They say so only when a stream could not be
  made blocking, and its output may be cut.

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
