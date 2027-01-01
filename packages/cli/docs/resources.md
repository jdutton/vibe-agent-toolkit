# vat resources - Markdown Resource Commands

## Overview

The `vat resources` commands provide intelligent discovery and validation of markdown resources,
including link integrity checking and anchor validation.

## Commands

### vat resources scan [path]

**Purpose:** Discover markdown resources in a directory

**What it does:**
1. Recursively scans for markdown files
2. Parses each file to extract links and headings
3. Publishes what it found as the shared report envelope
4. Exits 0 when it scanned at least one file, 1 when it scanned none

**Path Argument:**
- `[path]` restricts the scan to that subtree of the project
- Recursively finds all `*.md` / `*.html` files under that directory
- The path **replaces** the config's `resources.include` patterns
- The config's `resources.exclude` patterns **still apply** — a path run never
  scans build output, vendored trees, or test fixtures the project excluded
- To scan the project's full configured set, run without a path argument:
  `vat resources scan`

**Options:**
- `[path]` - Base directory to crawl (defaults to current directory)
- `--debug` - Enable debug logging
- `--verbose` - Add `data.files`: per-file link/anchor counts and content keys (`<parserKind>.sha256.<SHA-256 of the raw bytes>`)
- `--collection <id>` - Only report files in the named collection (config mode — no path argument).
  A name `resources.collections` does not declare is refused (`USAGE_INVALID`, exit 2)
- `--format <format>` - `yaml` (default) or `json`. The same document either way

**Exit Codes:** derived from the published document, never chosen beside it.
- `0` - Scanned at least one file, and admitted every file it enumerated
- `1` - A file enumerated but not admitted: one error finding each —
  `RESOURCE_UNREADABLE` (the read failed), `RESOURCE_PARSE_LIMIT_EXCEEDED` or
  `RESOURCE_PARSE_WORKER_DIED` (its parse was refused); or scanned nothing: one
  non-overridable `RESOURCE_CHECK_BROKEN` finding (the path or config
  enumerates no markdown, or `--collection` names a collection no file
  matched) — a scan of nothing is not a population
- `2` - The scan could not run: `[path]` names no directory (`USAGE_INVALID`), a
  directory the OS will not list (`INPUT_UNREADABLE`), an unusable config
  (`CONFIG_INVALID`)

**Output:** the shared report envelope on stdout — YAML, or JSON with
`--format json` (schema: `packages/cli/schemas/resources-scan.json`); logs on
stderr.

- `examined` — files enumerated, admitted or not. The scan's findings are
  the files it could not admit, and a `DOCUMENT_WITHHELD` warning for each document on the
  credentials list, whose links and headings it did not count.
- `durationMs` — wall time of the run.
- `data.root` is stated once and is the only absolute path in the document;
  every `data.files[].path` is relative to it.
- `data.collections` — resources per configured collection (`{}` when none).

`data.extentSource` names the enumerator that produced the population (`git` or
`filesystem`). It is derived from the load that ran rather than read back from
the environment, so two scans of one tree that report different populations
say which enumerator produced each.

The lab's population facet (`packages/lab`) reads this document: the file count
from `examined`, the population from `data.files` (so it runs the scan with
`--verbose`).

**Example:**
```bash
# Recursively scan all *.md files under docs/
vat resources scan docs/ --verbose
# Equivalent to: find all files matching docs/**/*.md pattern

# Output:
# ---
# status: ok
# examined: 12
# findings: []
# summary: { errors: 0, warnings: 0, info: 0 }
# gate: { strict: false }
# durationMs: 234
# data:
#   root: /home/you/my-project
#   extentSource: git
#   collections: {}
#   files:
#     - path: docs/README.md
#       links: 5
#       anchors: 3
#       contentKey: markdown.git-sha1.e6e2c08cbf071403dfa984bbf81e62b47f9b89de
```

**Requirements:**

- **`projectRoot`**: optional with **loud-cwd fallback**. When invoked with an
  explicit `[path]`, that path is the effective base. Without a path, VAT walks
  up from `cwd` for `vibe-agent-toolkit.config.yaml` then `.git/`; if neither is
  found, the command falls back to `cwd` and emits a single stderr warning
  identifying the fallback. The scan still completes — the warning is the
  contract that prevents silent surprise.
- **Config**: optional. Uses built-in include/exclude defaults if no config file
  is present.

See [Roots and Config — Canonical Concepts](../../../docs/concepts/roots-and-config.md)
for the loud-cwd fallback policy and the projectRoot discovery ladder.

### vat resources validate [path]

**Purpose:** Validate markdown resources with strict error reporting

**What it does:**
1. Recursively scans for markdown resources
2. Validates all links (internal, anchors, external if configured)
3. Publishes every finding flat in the shared report envelope
4. Exits 0 with no error-severity finding, 1 with one, 2 when it could not run

**Path Argument:**
- `[path]` restricts the scan to that subtree of the project
- Recursively finds all `*.md` / `*.html` files under that directory
- The path **replaces** the config's `resources.include` patterns
- The config's `resources.exclude` patterns **still apply** — a path run never
  scans build output, vendored trees, or test fixtures the project excluded
- To scan the project's full configured set, run without a path argument:
  `vat resources validate`

**Options:**
- `[path]` - Base directory to crawl (defaults to current directory)
- `--debug` - Enable debug logging
- `-v, --verbose` - Print warning and info findings on stderr too (errors are
  always printed there), and add `data.files`, one `{path, status, summary}` row
  per resource validated. Every other envelope field is identical in both modes.
- `--collection <id>` - Scope the whole report — findings, `examined` and so the
  exit code — to one collection's files. A finding at a path that never became a
  resource (a file the collection matched and could not read) stays in it. A name
  `resources.collections` does not declare is refused (`USAGE_INVALID`, exit 2)
- `--format <format>` - `yaml` (default), `json` (the same document), or `text`
  (one `location:line: severity: message [code]` line per finding, every severity,
  then a status line, on stdout). Under `yaml` and `json` the finding lines go to
  stderr instead — the errors only, with warnings and info collapsed into one
  count line, unless `-v` prints those too.
  Any other value is a usage error (exit 2) naming the three
  accepted values; so is a `--validation-mode` other than `strict` or `permissive`
- `--no-check-frontmatter-links` - Skip frontmatter URI-reference link validation across all collections (default: enabled)

**Exit Codes:** derived from the published document, never chosen beside it.
- `0` - No error-severity finding (warnings and info never fail it)
- `1` - At least one error-severity finding — including a run that validated no
  resource at all (`examined: 0`), which carries one non-overridable
  `RESOURCE_CHECK_BROKEN` finding rather than passing: a declared `--collection` that
  matched nothing or a path with no markdown is not a verdict about anything.
  It is also printed on stderr as its finding line, `error: Nothing was examined: … [RESOURCE_CHECK_BROKEN]`
  (under `--format text` that line is in the stdout document instead)
- `2` - The run could not finish (`status: error`, `error.code` says which):
  `[path]` or `--frontmatter-schema` names nothing, or the schema file is neither
  JSON nor YAML (`USAGE_INVALID`); an input the OS will not read, or a
  `--frontmatter-schema` that does not parse, whose `$ref` closure does not load
  (a `$ref` to a non-JSON/YAML file included), or that loads but does not compile
  (`INPUT_UNREADABLE`, refused before anything is crawled); an unusable config
  (`CONFIG_INVALID`)

**Output:** the shared report envelope on stdout (schema:
`packages/cli/schemas/resources-validate.json`):
- `examined` — resources validated
- `findings` — every finding, flat: `{code, severity, message, location, line?,
  link?, fix?, reference?}`, `location` relative to `data.root`
- `summary` — `{errors, warnings, info}` over `findings`
- `data.root` — the project root as you named it, the one base every `location` and `path` is
  relative to. Opened through a link, the project is still read under its real path (`roots.path`): the
  answers and the cache are the ones it has when opened directly, and so is what git ignores. Two
  exceptions: `vat audit` refuses a link as its argument (`USAGE_INVALID`), so give it the folder's own path
  or a path below the link; and VAT looks for its config in the folders above the path you gave, so a config
  above the folder a link leads to is found only by that folder's own path
- `data.collections` — per configured collection: `resourceCount`, `hasSchema`,
  `validationMode?`, `filesWithErrors`, and `summary` over its files' findings
- `data.population` — where the file list came from: `store` (the projection
  store answered), `derived` (the projection was built this run, including with
  `VAT_PROJECTION_STORE=0`, which skips only the store); never `null`
- `data.files` — under `--verbose` only

**Example (success):**
```bash
# Recursively validate all *.md files under docs/
vat resources validate docs/
# Equivalent to: find all files matching docs/**/*.md pattern

# Output:
# ---
# status: ok
# examined: 12
# findings: []
# summary: { errors: 0, warnings: 0, info: 0 }
# gate: { strict: false }
# durationMs: 456
# data:
#   root: /home/you/my-project
#   collections: {}
```

**Example (errors):**
```bash
vat resources validate docs/

# stdout:
# ---
# status: findings
# examined: 12
# findings:
#   - code: LINK_BROKEN_FILE
#     severity: error
#     message: "File not found: docs/missing.md"
#     location: docs/README.md
#     link: ./missing.md
#     line: 15
#   - code: LINK_BROKEN_ANCHOR
#     severity: error
#     message: "Anchor not found: #non-existent-section"
#     location: docs/guide.md
#     line: 42
# summary: { errors: 2, warnings: 0, info: 0 }
# gate: { strict: false }
# durationMs: 456
# data:
#   root: /home/you/my-project
#   collections: {}
```

Findings in a `jq` pipeline: `vat resources validate --format json | jq '.findings[] | "\(.location):\(.line) \(.code)"'`.

**Requirements:**

- **`projectRoot`**: optional with **loud-cwd fallback**. With an explicit
  `[path]` the path is used as the base directory; without it VAT walks for a
  `vibe-agent-toolkit.config.yaml` then `.git/` ancestor, and falls back to
  `cwd` with a stderr warning if neither is found.
- **Config**: optional. Defaults are applied when no config file is present;
  `--frontmatter-schema` is independent of config. It is a path (relative to `cwd`)
  or an npm bare specifier, JSON or YAML, and its cross-file `$ref`s resolve exactly as a
  collection `frontmatterSchema`'s do (see docs/guides/collection-validation.md).

**Leading-`/` URI-reference resolution.** Markdown body links and frontmatter
URI-references whose path component starts with `/` (e.g.
`[See](/docs/foo.md)`, `parent_spec: /docs/foo.md`) are RFC 3986 §4.2
absolute-path references and are resolved against the discovered `projectRoot`.
Once cwd-fallback has fired, the effective `projectRoot` is `cwd` and leading-`/`
links resolve against `cwd` — consistent with the loud-cwd contract. The
`absolute_no_root` failure mode fires only when `projectRoot` is genuinely
undefined (e.g. a programmatic embedder that did not supply one); leading-`/`
links that escape `projectRoot` via path traversal surface as
`absolute_escapes_root`. Both surface as `broken_file` issues.

See [Roots and Config — Canonical Concepts](../../../docs/concepts/roots-and-config.md)
for the projectRoot ladder, the loud-cwd fallback policy, and the rationale
behind RFC-3986-compliant leading-`/` resolution.

### vat resources query &lt;sql&gt; [path]

**Purpose:** Ask this tree's resource projection one read-only SQL question.

**Options:**
- `--param <value>` - A value bound to the next `?` placeholder (repeatable, in order)
- `--base <ref>` - The commit `changed_files` compares this tree with (below)
- `--format <format>` - `yaml` (default) or `json`
- `--debug` - Enable debug logging

**What the statement can read.** The run's own projection, never another repository's: each run
holds only the projection tables its statement names, as an identifier — plain, `"blobs"`,
`[blobs]` or `` `blobs` ``. A single-quoted `'blobs'` is a string, so a statement reaching a table
through one, as `FROM 'blobs'` does, is refused, whatever else it names. A statement reads only a
relation it names itself: one held because ANOTHER declared statement names it is refused, so a
check's verdict never depends on which other checks are declared. A statement reaching a relation
the run does not hold is refused, as is one that asks which relations exist or what the connection
did: the schema table (`sqlite_schema`, `sqlite_master`, `sqlite_temp_schema`), `pragma_*`
functions, `dbstat`, `changes()`, `total_changes()` and `last_insert_rowid()`. `json_each` and
`json_tree` over a column are answered, and so are `jsonb_each` and `jsonb_tree` where the
runtime's SQLite has them (SQLite 3.51.0 and later). Beside SQLite's own functions, VAT adds two:

- `sha256(x)`: the lowercase hex SHA-256 of a TEXT value's UTF-8 bytes or a BLOB's bytes (NULL for
  NULL). A number answers NULL, since SQLite and JavaScript spell `1.0` differently: hash
  `CAST(x AS TEXT)` for a number's spelling. NULL rather than a refusal, so a verdict over a
  mixed-type column never depends on the order a `WHERE`'s terms are tested in. TEXT holding
  invalid UTF-8 is hashed after each bad sequence becomes U+FFFD; `CAST(x AS BLOB)` hashes the
  stored bytes.
- `regexp(pattern, text[, flags])`, and the `text REGEXP pattern` operator that calls it: 1 when the
  pattern matches anywhere in `text`, else 0, NULL when either is NULL. The pattern is a JavaScript
  RegExp, always compiled with the `u` flag (a code point is one character; an escape `u` does not
  define is an error); `flags` may add `i`, `m` and `s`, each once, and nothing else (`g` and `y`
  would carry state from one row to the next). Anchor with `^` and `$` for a whole-value match. A
  `text` that is not TEXT (a number or a BLOB in `data__values.value`) is not matched: NULL, like a
  NULL; `CAST` it to match its spelling. A pattern that does not compile, a non-TEXT pattern, or
  flags that are not TEXT, repeat one, or add another refuse the statement (`USAGE_INVALID`), and
  they are checked before the text, so a malformed pattern over a column of NULLs is refused too.
  A call SQLite never makes, such as a pattern over zero rows, is never checked. ⚠️ The engine
  backtracks, so a pattern with nested quantifiers (`(a+)+$`) can run for minutes on a long text it
  does not match; only the run's budget stops it: `vat resources check`'s default, or `vat resources
  query --budget`. **`vat resources query` without `--budget` has no bound**: such a pattern runs
  until it ends or you kill it.

⚠️ **Every relation is a table, filled once before the statement runs, but a CTE is not.** SQLite
may inline a plain `WITH` term at each place it is read (the runtime's SQLite does so whether a
term is read once or more), and a read inside a correlated subquery, or one the planner places in
a loop over outer rows, then runs the term again for every outer row. An adopter's check that
attributed files to their nearest `package.json` through a CTE read from a correlated subquery
took 1.25 s with plain `WITH` and 0.024 s with `AS MATERIALIZED`, which computes the term once.
When a CTE reads `data__values`, `data__routes`, `resource_realizations` or a join of them and is
read from a subquery, write `AS MATERIALIZED`:

```sql
WITH manifests AS MATERIALIZED (
  SELECT path, substr(path, 1, length(path) - length('/package.json')) AS dir
    FROM data__routes WHERE path GLOB 'packages/?*/package.json'
)
SELECT ...
```

Read each `WITH` term once where you can. SQLite 3.54.1, which Node 24.24 has, counts every place a term is read again, `MATERIALIZED`
or not, toward a depth of 1,000, and refuses the statement past it: "VIEWs and/or subqueries nested too deep". With terms that each
read the one before twice, 8 levels run there and 9 do not; Node 22.23.3 (SQLite 3.51.3) runs 13. Read once each, 200 levels run on both.
If the terms cannot be merged, give the first of them to a [reduce](#reduces-rows-from-rows).

**Writing a check that stays fast.** These shapes make SQLite do more work than the question needs:

- `ts_import_targets` and `ts_program_files` have `config` in their key before `path`, so an `EXISTS` or `NOT EXISTS` that names no
  `config` reads the whole root again for each row. Ask once, as a list: `(root, path, ordinal) IN (SELECT root, path, ordinal FROM
  ts_import_targets)`, or `NOT IN`; a join on the three is as good. Over 12,000 imports, the whole command took 3.9 s with `NOT EXISTS` and 0.8 s with `NOT IN`
  (Node 24.24 on a laptop, rows already stored).
- `data__values` and `data__nodes` are filled with the rows of every routed file, whichever paths the `WHERE` asks for. Only the relations a
  run names are filled. With 1.6 million nodes stored, `data__values` for one small file took 1.7 s; `data__routes`, `data__files`,
  `data__documents` and `data__conditions` took 0.2 to 0.3 s each (same laptop). Keep large files a rule does not need out of `resources.extractors.data`.

- A correlated lookup into `data__values` must name its whole key (`root`, `path`, `variant`, `doc`,
  `pointer`), or it scans the file's rows for every outer row.
- A `GLOB` whose pattern is computed per row never uses an index. To read the entries below a
  pointer `p || '/x'`, put a key range in front: `pointer >= p || '/x/' AND pointer < p || '/x0'`
  (`0` is the character after `/`).
- A check can slow down because ANOTHER check routed more files. Joining `data__routes` to
  `data__nodes`, SQLite may start from the nodes of every routed file instead of the few routes the
  check wants. Write `data__routes r CROSS JOIN data__nodes n ON n.blob = r.blob AND n.variant =
  r.variant`: SQLite never reorders a `CROSS JOIN`, so the routes come first.
- Each `REGEXP` is one JavaScript call per row it is tested on. When the pattern holds a literal,
  put an `instr()` test for that literal in front, so SQLite rules most rows out before the call.

A write is refused before it runs,
`WITH … DELETE … RETURNING` included, and so is a statement holding a NUL character, since SQLite
drops everything after it. Placeholders are `?` only; a named one (`:p`, `@p`, `$p`, `#p`, `$$`,
`#$`) is refused. Rows of a statement without `ORDER BY` come in the same order warm or cold:
primary-key order for a plain scan of one relation; a join, `GROUP BY` or `DISTINCT` follows the
plan. That order, and with it `rowid` and the rows a `LIMIT` keeps, can change with any edit and with
the projection store off: a relation keyed by `blob` is in the order of its keys, and those are other keys then.

**Content relations**: what a file's bytes say, one set of rows per distinct content. `blob` is
`resource_realizations.contentKey`, which gives the paths:

| Relation | Key | Other columns |
|---|---|---|
| `blobs` | `contentKey` | `bytes`, `encoding`, `encodingSource`, `replacementCharacters`, `tokenEstimate`, `frontmatter`, `frontmatterValue`, `frontmatterError`, `frontmatterNotAMapping`, `anchors`, `wordCount`, `proseCodeUnits`, `codeBlockCodeUnits`, `linkCount`, `headingCount`, `sectionCount`, `findingCount` |
| `blob_references` | `blob`, `ordinal` | `rawRef`, `text`, `line`, `column`, `startOffset`, `endOffset`, `astIndex`, `syntacticForm`, `hasExtension`, `leadingAt`, `slashCount`, `variableExpansion`, `inCodeSpan`, `inFence` |
| `blob_sections` | `blob`, `ordinal` | `depth`, `title`, `slug`, `slugOccurrence`, `parentOrdinal`, `lineStart`, `lineEnd`, `bytes`, `tokens` |
| `blob_conditions` | `blob`, `code`, `ordinal`, `line`, `message` | `severity` |
| `harness_blob_facts` | `blob`, `harness` | `injectedBytes`, `injectedTokens`, `paths` |
| `harness_blob_imports` | `blob`, `harness`, `ordinal` | `rawRef`, `target`, `line` |
| `skill_text_facts` | `blob` | `lineCount`, `h1`, `frontmatterFence` (`none`, `unclosed`, `closed`), `matchCount`, `held` |
| `skill_text_matches` | `blob`, `ordinal` | `family`, `patternId`, `line`, `matchText`, `loneSurrogates` |

A `blob_conditions` row of code `BLOB_TEXT_WITHHELD`, severity `info`, is a file on the [credentials list](#configuration): it has no rows about its text because VAT keeps none. `check` names each such document (`DOCUMENT_WITHHELD`) and script (`TS_CREDENTIAL_FILE_NOT_ROUTED`), `query` says so on stderr when its statement reads what they say, and `validate` and `scan` name each document. A listed file no parser reads (a `.env`, a `.pem`) is not named.

- **`blob_sections.title` is the heading's text as a reader sees it**, without its markup:
  `## [1.2.0](url)` and ``## `1.2.0` `` both have the title `1.2.0`. For a heading's link, join
  `blob_references` on `blob` and `line = lineStart`.
- **An empty frontmatter block and no block both leave `blobs.frontmatter` NULL.** For a markdown
  file `skill_text_facts.frontmatterFence` tells them apart: `closed` when there is a block, `none`
  when there is not.
- **`harness_blob_facts` and `harness_blob_imports` are Claude Code's own reading** (`harness` is
  `claude-code`) of the files it loads as instructions: its `CLAUDE.md` and rules files and what they
  import, and the members of any extent declared with `claude-import` references. Another file has no
  row, which means "not read", never zero. `injectedBytes` and `injectedTokens` measure the text it
  injects, `paths` holds the globs that scope the file (NULL for none), and each import row is one
  `@` import: `rawRef` as written, `target` the path it asks for, still relative to the importing
  file, and `line`.

**Derived relations** — computed for the run, and only when the statement names one:

| Relation | Columns | Needs |
|---|---|---|
| `edges`, `edge_resolutions`, `lens_contexts` | the resolved link graph | — |
| `claude_context_chains`, `claude_context_loads` | what Claude Code loads at each working location | — |
| `changed_files` | `path`, `status` (`added` \| `modified` \| `deleted` \| `renamed` \| `type-changed`), `oldPath`, `similarity` | `--base <ref>` |
| `git_content` | `root`, `repository` (`''` for the repository the root is in), `path` | a git working tree |

`git_content` is git's own content under each root: every tracked file present in the worktree and
every untracked file no ignore rule covers. Data rows, script rows and maps are given both alike, and no relation says which a file
is: `changed_files` calls a staged new file and an untracked one `added`. A symlink is one listed name, with nothing beneath a
directory link. An ignored file, a tracked file deleted from the worktree, a skip-worktree file
absent from disk and a submodule's gitlink are not rows, and nothing beneath a submodule is listed.
It comes from the snapshot the run already takes and is git's membership, not the crawl's: the crawl
declines a symlink that `git_content` lists, and walks into a submodule that `git_content` does not.
Outside a git working tree, a statement naming `git_content`, a `tsconfig_*` or `ts__*` relation,
`ts_imports` or one of the resolved import graph's three relations (`ts_import_targets`, `ts_program_files`,
`ts_import_conditions`) is refused with the same code the crawl gives (table below), and every other statement
of the run is answered. A `ts__*` relation or `ts_imports` is refused only once a path of the run
matches a `ts` extension: where none does, the statement answers 0 rows.
A real repository with no `git` on `PATH` is not that case: the crawl's own snapshot fails the whole
run (`BACKEND_UNAVAILABLE`), a known defect in
[known-defects.md](../../../docs/contributing/known-defects.md). The names `git_content`,
`tsconfig_*`, `ts__*`, `ts_imports` and the resolved import graph's three relations are reserved, so a CTE of that name is refused as `USAGE_INVALID`. A directory git cannot list fails the run (`INPUT_UNREADABLE`), on
a warm run too.

**Data relations**: JSON, JSONC, JSON Lines and YAML files and `.npmrc` as rows, read only when a statement
names a `data__*`, `workspace_*` or `tsconfig_*` relation or one of the resolved import graph's three relations (the workspace, tsconfig and
resolve steps read their manifests and configs from these rows;
routing: `resources.extractors.data`, under
[Configuration](#configuration)). A file's rows are keyed by its content key (`blob`) and the
`variant` it was parsed as (`json` strict, `jsonc` with comments and trailing commas, `jsonl` JSON
Lines, one strict JSON document per LF-ended line, `yaml` a YAML 1.2 stream under the core schema,
`ini` an `.npmrc`), so identical bytes share one row set:

| Relation | Key | Columns |
|---|---|---|
| `data__files` | `blob`, `variant` | `documents`, `bom`, `nodeCount`, `maxDepth` |
| `data__documents` | `blob`, `variant`, `doc` | `rootType`, `nodeCount`, `maxDepth` |
| `data__nodes` | `blob`, `variant`, `doc`, `ordinal` | `parent`, `pointer` (RFC 6901, `''` at the root), `key`, `idx`, `depth`, `type`, `value`, `lexeme`, `childCount`, `tag`, `aliasOf`, `shadowed`, `line`, `column` |
| `data__conditions` | `blob`, `variant`, `doc`, `seq` | `node`, `code` (`DATA_DUPLICATE_KEY`, `DATA_LOSSY_NUMBER`, `DATA_NON_STRING_KEY`, `DATA_YAML_DUPLICATE_KEY`), `severity`, `message`, `line`, `column` |
| `data__routes` | `root`, `path` | `blob`, `variant`, `state` (`facts`, `defective`, `refused`), `code` |
| `data__values` | `root`, `path`, `variant`, `doc`, `pointer` | `key`, `depth`, `type`, `value`, `lexeme`, `line` |

- `data__nodes` lists every node in pre-order, containers included. The root has `depth` 1 and
  each child its parent's plus 1; `maxDepth` is the deepest container's depth, 0 when the root is a
  scalar. `line` and `column` are 1-based, at a member's key, the column in UTF-16 code units.
- `value` holds a scalar as SQLite stores its source type: a string is TEXT, an integer lexeme
  (`1`) INTEGER, any other number (`1.0`) REAL, a boolean INTEGER 1 or 0, and `null`, an object or
  an array NULL. `lexeme` keeps a number's source text; read `type` to tell `true` from `1`.
- **The last occurrence of a key wins.** An earlier occurrence and its descendants are
  `shadowed`, and each repeat is one `DATA_DUPLICATE_KEY` row in `data__conditions`.
- `tag` and `aliasOf` are YAML's; both are null for JSON. `tag` is a node's explicit tag as YAML
  resolves it (`!!str` is `tag:yaml.org,2002:str`, `!foo` stays `!foo`), null when the source wrote
  none.
- `data__routes` and `data__values` are computed for the run. `data__routes` has one row per
  routed path with its pair's `state`; `data__values` joins the routes to the nodes no later key
  shadows, so a question about a path needs no join:

```bash
vat resources query "SELECT path, value FROM data__values WHERE pointer = '/engines/node'"
```

- ⚠️ **A path no route covers has no rows, and that reads as a pass.** `data__values` and the
  row-set tables hold routed files only, so `WHERE path = 'x.json'` over a file that exists but is
  not routed selects zero rows, exactly as it does over a routed file with no violation. A check
  whose violation is "a row exists in file X" asserts its own input with an `examined` count over
  `data__routes`, so a file that is not routed, or falls out of routing later, fails as
  `RESOURCE_CHECK_EXAMINED_NOTHING` instead of passing:

  ```yaml
  checks:
    golden-has-no-title:
      description: The golden schema declares no title
      sql: "SELECT path FROM data__values WHERE path = 'schemas/golden.schema.json' AND pointer = '/title'"
      examined: "SELECT COUNT(*) FROM data__routes WHERE path = 'schemas/golden.schema.json' AND state = 'facts'"
  ```
- `blob` is a content key (`<parser>.<kind>.<hex>`), the identity of the bytes VAT read, not a
  documented digest: a tracked file in a git repository is keyed by its git object ID (`git-sha1` or
  `git-sha256`), and only a file read from disk by the SHA-256 of its bytes. Do not parse a digest
  out of it, or compare it with a hash of your own: it is VAT's own cache key, for joins only.

Every `data__*` relation answers from the routed files that have rows. A routed file with none is
one `DATA_FILE_NO_ROWS` error finding at its path, once per run of `check` or `query` that names a
`data__*`, `workspace_*` or `tsconfig_*` relation or one of the resolved import graph's three relations. A run whose statements name only
`workspace_*`, `tsconfig_*` or resolved import graph relations reports only the files those steps read (for the
workspace step each `package.json` and `pnpm-workspace.yaml`, which a `tsconfig_*` or resolved-graph statement
also runs for its workspace links), though it still extracts
every routed file. Under `check --check foo`, only what `foo` names counts. The finding names the file's state, code and remedy: `defective`
(the bytes or the file decide it: fix it or `exclude` it) or `refused` (this run decided it: run
again). A root `package.json`, `pnpm-workspace.yaml` or `tsconfig.json` is never told to `exclude`
itself, whatever the run named, since that can refuse the workspace or tsconfig relations
`DATA_REQUEST_UNROUTED`: it is told to fix the file, make it smaller or simpler, or run again, the
same remedy the refusal of those relations gives. The finding fails the run
(exit 1); `query` still publishes its rows, and every check still reports its own findings. Which
code is which state:
[validation-codes.md](../../../docs/validation-codes.md#data-instance-codes). Ask `data__routes`
which files those are.

A routed file's rows are held to the data extractor's own output caps: 262,144 rows (nodes,
conditions, and its file and document rows) and 64 MiB of the rows' JSON, against 16,384 rows and
4 MiB for a markdown or HTML document; the depth cap (1,000 levels) is the same for both. A file
past one is `defective` with `PARSE_LIMIT_EXCEEDED`, and no config moves them. A 1.1 MB JSON Schema
document is about 23,000 rows and 6.6 MB of rows' JSON. With no projection store
(`VAT_PROJECTION_STORE` off, or a tree git cannot key: one outside a git repository, with a
skip-worktree file on disk inside a directory a sparse index holds collapsed, with two paths that are
one file on disk, such as `A.md` and `a.md` on a Mac, or with a Git LFS file that is neither pulled nor
a pointer, or that cannot be read), a run holds at most 64 MiB of extracted rows' JSON in memory, and a routed file past that is `refused` with `PARSE_LIMIT_EXCEEDED`, named; with
the store on, row sets are written as they are extracted, so no such bound applies. Nor does it when
the store is full, locked or damaged: the run writes them to a temporary file of its own. Only when that
file fails too does the bound return, and passing it refuses the run (`BACKEND_UNAVAILABLE`), not the file.

**A check takes its subjects from `data__routes WHERE state = 'facts'`.** A file with no rows is
already its own error finding, and it has no values: a check that takes every routed path as a
subject and then asks `data__values` for something reads that file as "declares nothing" and
reports a second, false finding. The same goes for a `workspace_packages` member whose
`package.json` route is not `facts`. Only an existence question ("is this file routed at all?")
reads every route whatever its state, because a broken file still exists.

**YAML rows.** A file routed as `yaml` is read as YAML 1.2 under the core schema:

- **Every document is rows.** `doc` numbers a stream's documents from 0, each with its own
  ordinals; `data__files.documents` counts them, `nodeCount` sums them and `maxDepth` is the
  deepest. An empty stream (nothing, or only comments) is a `data__files` row with `documents` 0
  and no other rows; a document with no content (`---` alone) is one null root.
- **Aliases are expanded.** An alias is a copy of the node its anchor names: one row per copied
  node, each with `aliasOf` the ordinal of the row it copies (the anchored node for the alias's own
  row, the matching descendant for each copied one), so a query sees the value wherever it is used.
  Every other row has `aliasOf` null. The alias's own row is placed at the alias; a copied
  descendant keeps its original's `line` and `column`. Expanded rows count against the
  `outputRows` and `outputBytes` caps like any other, and the walk stops at the first cap they
  pass, so an alias bomb (many rows, or one long string aliased many times) is
  `PARSE_LIMIT_EXCEEDED` before its expansion is written out. A stream stops being read once its
  documents alone pass `outputRows`, and a document nested past `outputDepth` is refused before it
  is composed. An alias naming no anchor before it is `DATA_PARSE_ERROR`.
- **`<<` is a key like any other.** It is stored literally, with its value, and never merged into
  its mapping: query `pointer` `/<<` (or the alias's rows under it), not the merged keys.
- **A key that is not a string** (`1:`, `true:`, `~:`, a collection) keys its member by its trimmed
  source text and raises `DATA_NON_STRING_KEY`; repeated keys compare by that text. A key YAML itself
  holds equal to an earlier one (a scalar by tag and canonical value, a collection by tag and content,
  an alias as the node it names: `~` and `null`, `1` and `0x1`, `[a]` and `[ a ]`) also raises
  `DATA_YAML_DUPLICATE_KEY`, naming no key.
- **Only YAML 1.2 is read.** A `%YAML` directive naming any other version is `DATA_YAML_VERSION`
  (`defective`). No YAML 1.1 reading is applied: `yes`, `on` and `no` are strings, `0777` is the
  decimal 777, and `<<` is not a merge. A YAML 1.1 tag (`!!binary`, `!!timestamp`, `!!omap`,
  `!!pairs`, `!!set`) is kept in `tag` and its node read as written, never decoded: a `!!binary`
  or `!!timestamp` is a string of its source text, an `!!omap` or `!!pairs` an array of one-member
  objects, a `!!set` an object whose values are null.
- **Numbers keep their source text.** `lexeme` is the number as written (`0x1F`, `+1`, `1e3`,
  `.inf`). `value`'s storage class follows the lexeme rule above, which reads only an optional
  minus and digits as an integer, so `0x1F`, `0o17` and `+1` are stored REAL (31.0, 15.0, 1.0) and
  a `type = 'number'` filter, not `typeof(value) = 'integer'`, finds them. `.inf`, `-.inf` and
  `.nan` are `DATA_LOSSY_NUMBER`: `.inf` reads back as a REAL infinity, and `.nan` as NULL, since
  SQLite holds no NaN.
- **Line and column mean what they mean for JSON.** CR, LF and CRLF are each one line break, a
  lone CR included, and columns count UTF-16 code units.

**`.npmrc` rows.** Every `**/.npmrc` is read as `ini`, by npm's own `ini` parser, as one document
whose root is an object:

- **Only allowlisted keys are stored, never secrets.** An `.npmrc` routinely holds credentials
  (`_authToken`, `_auth`, `//<registry>/:...`), so only the top-level keys on a reviewed list
  (`NPMRC_ALLOWED_KEYS` in `packages/resources/src/projection/data-ini.ts`: today
  `link-workspace-packages`) become rows. Every other key, and everything from the first
  `[section]` header on, is dropped before any row, condition or message is built, and no
  condition or message quotes a value or a line of the file. The bracketed-array form (`key[]=v`)
  is dropped too.
- **Values are what `ini` returns.** A string, stored as written: `${VAR}` is stored literally,
  never expanded, because the environment is not a file fact. `true`, `false` and `null` (quoted or
  not) and a bare key are a boolean or null node. Never a number, so `lexeme` is null.
- **Last occurrence wins,** as npm and pnpm read it: earlier ones are `shadowed`, each repeat one
  `DATA_DUPLICATE_KEY` naming the key, never a value.
- **No other route reaches the allowlist.** `.npmrc` is always `ini` (a `jsonc` glob does not
  apply to it), and no other file is ever `ini`: `include` routes by extension and no extension
  means `ini`. Only `exclude` keeps an `.npmrc` out.

**TypeScript relations**: the module surface of TypeScript and JavaScript files as their syntax
states it, read only when a statement names a `ts__*` relation or `ts_imports` (routing:
`resources.extractors.ts`, under [Configuration](#configuration)). Every git-content file with a
routed extension, in lower case (not `a.TS`), outside `**/node_modules/**` and not on the [credentials list](#configuration) (`.env.js`; each is a
`TS_CREDENTIAL_FILE_NOT_ROUTED` warning) is routed to one variant, and parsed
by the TypeScript VAT ships (`createSourceFile`, never a program, never the project's own
TypeScript) under a fixed file name per variant, so a file's rows depend on its bytes and variant
alone:

| Variant | Files |
|---|---|
| `ts` | `.ts`, `.mts`, `.cts`, not a declaration file |
| `dts` | every name TypeScript reads as a declaration file: ending in `.d.ts`, `.d.mts` or `.d.cts`, or ending in `.ts` with a base name containing `.d.` (`a.d.json.ts`) |
| `tsx` | `.tsx` |
| `js` | `.js`, `.jsx`, `.mjs`, `.cjs` |

A gitignored file is never routed, on any crawl lane, and a tracked symlink is not followed, so
it has no rows (its target has rows at its own path). Rows are keyed by `blob` and `variant`; the
two derived relations are computed for the run:

| Relation | Key | Columns |
|---|---|---|
| `ts__files` | `blob`, `variant` | `moduleSyntax`, `hasJsx`, `globalAugmentation` |
| `ts__imports` | `blob`, `variant`, `ordinal` | `kind`, `specifier`, `specifierForm`, `argumentCount`, `typeOnly`, `hasClause`, `hasDefault`, `hasNamespace`, `namedBindings`, `typeOnlyNamed`, `resolutionMode`, `attributeType`, `scope`, `line`, `column`, `nodeLine`, `nodeColumn` |
| `ts__import_names` | `blob`, `variant`, `import`, `seq` | `imported`, `local`, `typeOnly`, `line`, `column` |
| `ts__exports` | `blob`, `variant`, `seq` | `name`, `kind`, `local`, `imported`, `import`, `typeOnly`, `space`, `line`, `column` |
| `ts__routes` | `root`, `path` | `blob`, `variant`, `state` (`facts`, `defective`, `refused`), `code` |
| `ts_imports` | `root`, `path`, `ordinal` | every other `ts__imports` column but `blob`, then `package`, `builtin`, `lexicalTarget` |

- `ts__files.moduleSyntax` is whether the file has `import`, `export` or `import.meta` syntax
  (TypeScript's own test); `hasJsx` whether it holds a JSX element, self-closing element or
  fragment. They are the two syntax facts TypeScript's module detection reads.
  `globalAugmentation` is whether it holds a `global` augmentation block (`declare global`) at top
  level or directly inside a `declare module 'm'` body. It reports syntax, whether or not TypeScript
  accepts the block there: it refuses one in a file that is not a module, for example, so a check
  that wants working augmentations also reads `moduleSyntax`.
- `ts__imports` has one row per module reference, in source order, of a closed list of `kind`s:
  `import`, `export` (with a module specifier), `importEquals` (`import x = require('m')`),
  `dynamic` (`import(...)`), `importType` (a type-position `import('m')`), `require` (a call whose
  callee is the identifier `require`), `createRequire` (a call through a `createRequire(...)`
  result), `ambient` (`declare module 'm'`), `referencePath`, `referenceTypes`, `referenceLib`
  (`/// <reference ...>`), and in `js` files only `jsdocImport` and `jsdocImportType`. Names are
  matched by spelling, never by what they bind. Any other way of loading a module (a `require` reached through another
  name, `new Worker(url)`) is no row, and neither is what only asks where a module is: `require.resolve('a')`,
  `createRequire(u).resolve('a')`, `import.meta.resolve('a')`. So no `kind` is a boundary by itself: a rule about what
  a file may load takes every `kind` that loads, and says that it does not see these.
  `specifier` is the text when it is a string literal or a template literal with no substitutions
  (a call's argument read through any parentheses around it), else null; `scope` is `module` (a
  top-level statement), `ambientModule` (inside a `declare module` body) or `nested` (inside a
  function, method, accessor or constructor that has a body, a class, a block or a nested statement;
  "inside" a function with a body includes its parameter initializers and its parameter and return
  type annotations, so `function f(a = import('x')) {}` and `const f = (): import('r').R => 1` are
  `nested`, while the same annotation on a body-less overload signature, a function type or a
  body-less declaration is `module`).
- **Which references load a module at run time.** To leave out those only of types, keep the `ts_imports` rows with

  ```sql
  NOT typeOnly AND scope <> 'ambientModule' AND kind IN ('import', 'export', 'importEquals', 'dynamic', 'require', 'createRequire')
  ```

  This keeps every form that loads the module under some build. Among them are `import { type T } from`, `import {} from` and the same two with `export`: they load it under
  `verbatimModuleSyntax`, or when Node strips the types, but `tsc` without that option drops them. If yours is such a build, add
  `AND (NOT hasDefault AND NOT hasNamespace AND typeOnlyNamed = namedBindings) IS NOT TRUE`. Never write that as `NOT (...)`: both counts are null where there is no list of
  names in braces (`import './a.js'`, `export * from`, `import()`, `require()`), so `NOT` drops those rows and the check passes on them.
  `tsc` without that option also drops an `import` whose names are used only as types, or not at all, and no column says so.
- `ts__import_names` has one row per local binding of a static import, an `importEquals` or a `require`: `imported` is the name
  bound, `default`, or `*` for a namespace import and a whole-module `require`; `import` is the
  reference's `ordinal`. A `require` binding is rowed for a module-scope `const`, `let` or `var`
  only; `const { a: b } = require('m')` is `imported = 'a'`, `local = 'b'`. What an `import()` call is assigned to, whole or taken apart
  (`const m = await import('m')`, `const { a } = await import('m')`), has no row here: the call has only its `dynamic` one in `ts__imports`.
- `ts__exports` has one row per exported name or form of a top-level statement: an export inside a
  namespace, `declare module` body, block or function is not the file's. `kind` is `declaration`,
  `local`, `expression`, `reexport`, `star`, `namespace`, `assignment` (`export =`,
  `module.exports =`, whose `name` is null), `cjs` (`exports.x =`, `module.exports.x =`, plain `=`
  only), `globalNamespace` or `importAlias`. Rows are one per exported form, not one per name:
  the overload signatures of a function and each repeated CommonJS assignment (`exports.x = 1;
  exports.x = 2;`) repeat a `name` across rows.
- `ts__exports.space` is whether the row exports a type, a value or both, as this file's syntax
  states it:

  | `space` | Exports |
  |---|---|
  | `type` | an interface, a type alias, a namespace holding only types, any type-only export (`export type { x }`, `export type *`) |
  | `value` | a variable, a function, an expression that is not a name (`export default 1 + 2`, `exports.x = 1`) |
  | `both` | a class, an enum (`const enum` included), a namespace holding a value, a class expression (`export =`, `exports.x =`) |
  | null | the file does not say: `export { x }`, a re-export, `export *`, `import x =`, `export as namespace`, a bare or dotted name after `export default`, `export =` or a CommonJS `=`, a namespace with no value of its own that exports a name from elsewhere (`export { I }`), and most `module.exports =` (below) |

  **Null means "follow it", never `value`.** A check that needs a value must resolve a null row (by
  `local` in this file, or `imported` through `import`) or report it, so write `space IS NULL` as its
  own case: `space <> 'type'` silently drops null rows. No column says whether an export is a function: that takes a map. A name exported by two declarations
  (`export const A` beside `export type A`) has a row for each, so read a name's rows together.

  `module.exports =` is `both` for a class expression and `value` only for a function, an array, a
  literal (a template included) or an object with no spread and no shorthand name, written with no
  parentheses or operator around it. Any other value is null: `require('./b.js')`, a call, `{ ...b }`
  and `{ a, b }`, through which an importer can have another module's types, and also `-1` and
  `({ a: 1 })`, through which it has none.

  Two bounds in a `js` file, where a `value` row can also be a type for an importer. What only a
  JSDoc comment types is not read: `@typedef`, `@callback` and `@enum` have no row and change no
  other row's `space`, and neither does a `@type` on `module.exports =`. An export the file uses as a
  constructor is `value`: a function with `this.x =` in its body or `@constructor`, and any function or variable export,
  whatever its initializer, when the file assigns to its `prototype` or to a member's
  (`export const C = make(); C.prototype.m = ...`, `export const C = {}; C.D.prototype.m = ...`).
- **All that a module exports,** through `export *` as far as it goes. A `star` does not hand on `default`:

  ```sql
  WITH RECURSIVE
    own AS MATERIALIZED (
      SELECT root, path, name, kind, import AS ordinal FROM ts__exports JOIN ts__routes USING (blob, variant)
      WHERE kind <> 'globalNamespace'),
    stars AS MATERIALIZED (
      SELECT DISTINCT o.root, o.path, i.specifier, t.target
      FROM own o JOIN ts_imports i USING (root, path, ordinal) LEFT JOIN ts_import_targets t USING (root, path, ordinal)
      WHERE o.kind = 'star'),
    reached(root, path, at) AS (
      SELECT root, path, path FROM ts__routes
      UNION
      SELECT r.root, r.path, s.target FROM reached r JOIN stars s ON s.root = r.root AND s.path = r.at WHERE s.target IS NOT NULL)
  SELECT r.root, r.path, coalesce(o.name, o.kind) AS name FROM reached r JOIN own o ON o.root = r.root AND o.path = r.at
  WHERE o.kind <> 'star' AND (r.at = r.path OR o.name IS NOT 'default')
  UNION
  SELECT r.root, r.path, '* from ' || s.specifier FROM reached r JOIN stars s ON s.root = r.root AND s.path = r.at
  WHERE s.target IS NULL OR (s.root, s.target) NOT IN (SELECT root, path FROM ts__routes)
  ```

  A row `* from ...` is a `star` VAT cannot follow, such as one to a package, to a missing file or to a file that has no `ts` rows: its names are not in the list. `assignment` stands for `export =`.
  A name that two stars bring from different modules is listed, though the language exports neither. Names of types are listed too.
- **Positions.** `line` and `column` mean what they mean in `data__nodes`: 1-based, CR, LF and CRLF
  each one break (a lone CR included; U+2028 and U+2029 are not breaks, where TypeScript's own
  messages count them), columns in UTF-16 code units. An import row is placed at its specifier's
  opening quote (`nodeLine`, `nodeColumn` at the declaration or call that carries it, where an
  ESLint rule reports); a name or export at its name token (a default export at `default`).
- **`ts_imports`** is `ts__imports` for every routed `facts` pair, with the facts that depend on
  the path or the run and so are never stored. `package` is the npm package a bare specifier
  (starting with none of `.`, `/`, `#` or a `scheme:`) names: its first segment, or its first two
  when it starts with `@`; null otherwise, `node:` specifiers included. Always null for
  `referencePath`, `referenceTypes`, `referenceLib` and `ambient`. `builtin` is 1 when the
  specifier starts with `node:` or the running Node's `isBuiltin()` says it names a builtin, so it
  is a fact of the Node VAT runs under; always 0 for `referencePath`, `referenceTypes`,
  `referenceLib` and `ambient`. `lexicalTarget` is a relative specifier folded against the file's
  directory (`.` and `..` segments only, no host), relative to the root; null otherwise. For
  `referencePath` it is set for any non-absolute specifier (`globals.d.ts` is read as
  `./globals.d.ts`, and a backslash is read as `/`, so `..\g.d.ts` folds as `../g.d.ts`) and null for an absolute one; always null for `referenceTypes` and
  `referenceLib`; for every other kind it is set only when the specifier starts `.`, `..`, `./` or
  `../`. A check reads this relation, so it never
  repeats the routes join or the string rules:

```bash
vat resources query "SELECT path, specifier FROM ts_imports WHERE package = 'lodash'"
```

Every `ts__*` relation and `ts_imports` answer from the routed files that have rows. A routed file
with none is one `TS_FILE_NO_ROWS` error finding at its path, once per run of `check` or `query`
that names a `ts__*` relation or `ts_imports`, and it fails the run (exit 1), as `DATA_FILE_NO_ROWS`
does for data files. Any TypeScript parse diagnostic is `TS_PARSE_ERROR` (`defective`), since a
tree TypeScript recovered from an error can invent or drop an import: JSX in a `.ts` file is one,
and so is syntax newer than the TypeScript VAT ships. TypeScript-only syntax in a `.js` file is not a
parse diagnostic, so that file has rows. A file is held to the document caps (16,384 rows, 4 MiB of
rows' JSON, 1,000 levels of `(`, `[`, `{` and template nesting, counted before the parse). Which
code is which state:
[validation-codes.md](../../../docs/validation-codes.md#typescript-instance-codes). Ask
`ts__routes` which files those are.

**Workspace relations**: which `package.json` files are members of each analysis root's npm,
yarn, bun or pnpm workspace, and which member each member's dependencies name. Computed per run from the
data rows, never stored, read only when a statement names one:

| Relation | Key | Columns |
|---|---|---|
| `workspace_packages` | `root`, `path` | `dir` (`.` for the root), `name`, `version`, `private`, `workspaceRoot` |
| `workspace_dependencies` | `root`, `path`, `field`, `name` | `range` (as written), `targetPath` (the `package.json` of the member it names, or null), `protocol` (`workspace`, `catalog`, `npm`, `link`, `file`) |
| `workspace_conditions` | `root`, `path`, `code`, `seq` | `message` |

- **Membership.** The root `package.json`'s `packageManager` decides: `pnpm` reads
  `pnpm-workspace.yaml`'s `packages`; `npm`, `yarn` and `bun` read `package.json#workspaces` (an
  array, or yarn's `{ packages }`). With no `packageManager`, the manager is read from which files
  exist at the root, by path only and never their content: a `pnpm-workspace.yaml` means pnpm,
  otherwise exactly one manager's lockfiles name it (`.yarnrc.yml` means yarn berry, `yarn.lock`
  without it yarn 1), a `WORKSPACE_MANAGER_INFERRED` condition naming the files. With no lockfile,
  or several managers', it is `WORKSPACE_MANAGER_UNKNOWN`: membership is still `workspaces`, and a
  dependency whose target depends on the manager (the root's name, a nameless member's folder
  name, a `workspace:` path, a bare path the managers read differently, `link:<package name>`) has
  `targetPath` null with the same code. The manager's conditions sit at the root `package.json`
  (`.` when the run holds none). yarn 1 reads `workspaces` only from a root `package.json` whose
  `private` is truthy; a root listing a workspace package without it declares no workspace
  (`WORKSPACE_NOT_DECLARED`). A `pnpm-workspace.yaml` with no root `package.json` is a
  pnpm workspace with no root row. pnpm ignores `node_modules` and `bower_components` (a `test` directory is a member like
  any other). Patterns are canonicalised (`./packages/*`, `..` segments) and `!` excludes; a member
  is a `package.json` whose directory a pattern matches. The root `package.json` is always the
  `workspaceRoot` row; a root that declares no workspace has no rows. `field` is `dependencies`,
  `devDependencies`, `peerDependencies` or `optionalDependencies`.
- **pnpm versions.** The one version rule read is what `pnpm-workspace.yaml` without `packages`
  means: before pnpm 10.5, every package when the file has no other key (pnpm refuses a file with
  other keys, a `WORKSPACE_PACKAGES_MALFORMED` condition, and VAT reads the root only); from 10.5,
  the root only. With no pnpm version that file is a `WORKSPACE_MANAGER_VERSION_UNKNOWN` condition
  and the root only is read.
- **What `targetPath` names.** The member a dependency **names**, a structural fact, never the
  package an installer would link: that depends on registry versions, the manager's version
  checks, `link-workspace-packages` from user-global config or the environment, catalogs and
  `enableTransparentWorkspaces`, none of which a repository holds. (The design spec reads
  `targetPath` as the member a dependency links; this names instead, awaiting the spec owner's
  confirmation.) A `workspace:<path>`, `file:` or `link:` range, or a bare path (no protocol
  prefix, such as `../b`), names the member at that directory: `file:`, `link:` and a bare path
  from the declaring package, a `workspace:` path from the declaring package under pnpm and bun and
  from the project root under yarn berry; npm and yarn 1 have no `workspace:` path form. A bare
  path's `protocol` is labelled as its manager reads it: under pnpm `link` for a directory and
  `file` for a tarball, otherwise `file`. A path naming no member, or bun's `link:<package name>`
  (a `bun link` registration, not a directory), is null with `WORKSPACE_PATH_UNRESOLVED`. Every
  other range (`workspace:*`, `workspace:^1.2.0`, `catalog:`, a plain range, a git URL) names the
  member whose name is the dependency's name; `npm:<name>@`, and pnpm's and bun's
  `workspace:<name>@`, name `<name>`. npm names a member with no `name` by its folder (the `name`
  column stays null); under any other manager that member is `WORKSPACE_MEMBER_NAMELESS` and no
  name reaches it. No version is checked, no catalog resolved and no `.npmrc` read. The root is
  reachable by name under yarn berry and pnpm (any range) and bun (`workspace:` only, and a member
  of the same name wins), never under npm or yarn 1. Two members a name reaches with one name are
  each `WORKSPACE_DUPLICATE_NAME`, and a dependency on that name is null. A `package.json` routed
  as `jsonc` is read from its `jsonc` rows with a `WORKSPACE_READ_AS_JSONC` condition: every
  package manager parses it as strict JSON. A check judges policy in SQL over `protocol` and `range`: "a
  dependency that names a member must use `workspace:`" is
  `protocol <> 'workspace' AND targetPath IS NOT NULL`.
- **A defective member** (a member `package.json` with no rows) keeps its `workspace_packages` row
  with `name`, `version` and `private` null, has no dependency rows, and is a
  `WORKSPACE_MEMBER_NO_ROWS` condition; a member routed away with `exclude` is the same row with
  `WORKSPACE_MEMBER_EXCLUDED`. While a member's name is unknown, every name match in its root is
  uncertain, and the root carries one `WORKSPACE_TARGET_UNKNOWN` condition at its `package.json`
  naming those members: a null `targetPath` may name one of them, and so may a match, since a name
  may be shared.
- **A `workspace:` dependency under a root that declares no workspace** is a condition at its
  manifest, never a refusal: `WORKSPACE_NOT_DECLARED` when pnpm is the manager and the root holds no
  `pnpm-workspace.yaml`, `WORKSPACE_ROOT_OUTSIDE_ROOT` otherwise (run VAT from the workspace root;
  for a fixture, route it away with `exclude`, which ends it).
- **A root that cannot be answered** has no rows. That is a root input that decides membership with
  no rows (the root `package.json`, or a `pnpm-workspace.yaml` the rules read:
  `WORKSPACE_ROOT_NO_ROWS`), one routed away (`DATA_REQUEST_UNROUTED`; routing it back is the only
  way to this root's rows), a repeated `packages` key, or one beneath it, in `pnpm-workspace.yaml`
  (`WORKSPACE_DUPLICATE_KEY`), or a `<<` merge key beneath `packages`, or at the top level of a file
  with no `packages` of its own (`WORKSPACE_MERGE_KEY`: pnpm's js-yaml refuses the first and merges
  the second, while the rows hold `<<` literally). **What a query sees:** while
  another root answers, the refused root has no `workspace_packages` or `workspace_dependencies`
  rows and one `workspace_conditions` row, `WORKSPACE_ROOT_REFUSED`, at the refusing file, its
  message leading with the code. When no root answers, all three relations refuse, the code
  leading the message: `RUN_INCOMPLETE` when a rerun may answer (a root input hit the time cap,
  changed under the run, lost its parse worker, or found the file busy or the machine out of open files), `INPUT_UNREADABLE`
  otherwise. The refusal still carries every `DATA_FILE_NO_ROWS` finding, so the
  file that failed is named in the same output. The `data__*` relations over the same files still
  answer.
- **A workspace above the analysis root.** A root that declares no workspace, holds a
  `package.json` and sits below its repository's git top level gets a `WORKSPACE_ROOT_MAY_BE_ABOVE`
  condition at `.`: a workspace above may hold its packages, and the relations have no rows for it.
  A check over workspace membership should read `workspace_conditions` for these gap codes.
  Every code: [validation-codes.md](../../../docs/validation-codes.md#data-instance-codes).

A member dependency that names another member but is not written `workspace:`:

```bash
vat resources query "SELECT path, field, name, range FROM workspace_dependencies WHERE targetPath IS NOT NULL AND protocol <> 'workspace'"
```

**TypeScript config relations**: which TypeScript configurations the `package.json` scripts
compile, and what TypeScript's own config parser makes of them. Read only when a statement names
one; each config's answer is kept in the projection store and computed again only when something it
read changed, by the TypeScript VAT ships (its version is
`data.typescriptVersion` and a stderr line naming the relations it answered; the project's own
`typescript` is never loaded). The
answer is over `git_content` only:

| Relation | Key | Columns |
|---|---|---|
| `tsconfig_invocations` | `root`, `path`, `script`, `segment`, `ordinal` | `package`, `packageDir`, `compiler`, `project`, `config`, `buildMode`, `line` |
| `tsconfig_references` | `root`, `config`, `ordinal` | `spec` (as written), `path` |
| `tsconfig_closure` | `root`, `config`, `member` | `distance` (the shortest `references` path; 0 for the config itself) |
| `tsconfig_configs` | `root`, `path` | `outDir`, `rootDir`, `baseUrl`, `allowJs`, `resolveJsonModule`, `composite` |
| `tsconfig_extends` | `root`, `config`, `ordinal` | `path` (each base, then its own bases) |
| `tsconfig_files` | `root`, `config`, `path` (a root file of the config, among git content) | |
| `tsconfig_paths` | `root`, `config`, `pattern`, `ordinal` | `target` (as written), `basePath` (`baseUrl` when set, else the directory of the config that set `paths`) |
| `tsconfig_conditions` | `root`, `path`, `code`, `seq` | `message`, `kind`, `reached` |

- **Invocations.** Each routed `package.json` script (its last occurrence when the name repeats)
  is split into commands on `&&`, `||`, `;`, `&`, `|`, `|&` and a newline (`segment`; an empty command
  is not counted), then into words, never inside quotes; a redirection (`2>&1`, `&>log`) is dropped
  with its target, and a comment is skipped. These are the rules of `sh`; those of Windows' `cmd`,
  which npm uses there, are not read. A segment compiles when a token's
  basename is a compiler: `tsc`, `tsc-native` and `ngc` by default, or the list in
  `resources.typescript.compilers`. The arguments are read as tsc's own command line: options are
  case-insensitive and take no `=value` (`--project=x` is an error and a segment with no row);
  `-b`/`--build` counts only as the first argument, and its positionals are the projects (`ordinal`
  orders them; none means the package's `tsconfig.json`); `-p`/`--project` names a file when the path
  is git content or ends in `.json`, else a directory, which names its `tsconfig.json`. Source files
  on the command line mean no config is read, and `--version`, `--init`, `--help`, `--showConfig` and
  `-b --clean` compile none: none of those has a row. A bare `tsc` walks up from the package to the
  nearest `tsconfig.json`. A named file that is not git content has a null `config` and a
  `TSCONFIG_INVOKED_MISSING` condition at the `package.json`. What the script text does not settle
  gives a `TSCONFIG_INVOKED_UNKNOWN` condition instead of a row: a compiler named inside a word
  that holds more than a name (`concurrently "tsc -p a"`, `sh -c "tsc;eslint"`, `--exec=tsc`, a
  command substitution), or from a here-document, a here-string, a process substitution or an unclosed
  quote on (`kind` `unread-command`, or `printed-text` for an argument of `echo` or `printf`,
  quoted or not, in a script with no pipe: `echo "run tsc"`); and, with `kind` `unsettled-project`, a compiler that does run: after a
  `cd` earlier in the script or a
  launcher option that changes the directory (`-C`, `--dir`, `--cwd`, `--prefix`, `--filter`), an
  argument the shell expands (`packages/*`, `$VAR`) or a response file, a bare `tsc` with no
  `tsconfig.json` at or above the package inside the root, or a compiler after a word not known
  to pass its arguments on, whatever they say (`concurrently tsc "node server.js"`, `npm-run-all tsc`;
  known are `npx`, `bunx`, `npm`, `pnpm`, `yarn`, `bun`, `node`, `exec`, `dlx`, `run`, `x`, `env`, `cross-env`, `time`,
  `typescript`, and any option or `VAR=value` word). Limits: a bare argument is read as a source
  file by its extension, after skipping the values of the common value-taking options; a package
  manager runner that changes the working directory other than by those flags (`pnpm -r exec tsc`) is not resolved to the right package and gives a row for the invoking one.
- **Which configs are parsed.** Only demanded ones: the configs the invocations name, the configs
  `resources.typescript.configs` declares, and their `references` closure. A config reached only through `extends` is parsed as part of its chain and
  has no `tsconfig_configs` row. Path columns are relative to the root, `.` for the root itself.
- **Declared configs.** `resources.typescript.configs` lists configs no script compiles (a build
  config run another way), each a path relative to the directory of the config file, written with
  `/` (`./...`, `../...` or a file name). An absolute path (POSIX, Windows drive or UNC), a package
  name (`pkg/tsconfig.json`, `@s/p/tsconfig.json`) or a backslash is `CONFIG_INVALID` at config
  load, which fails every command that loads the config: the config is committed, so an absolute
  path holds on one machine only, a package name would change with what is installed, and a
  backslash separates only on Windows. An entry is spelled as a `tsc -p` argument is: one ending in
  `.json` or naming a git-content file is that file, anything else a directory holding
  `tsconfig.json` (`.` is `./tsconfig.json`). Only the analysis root and the config file's
  directory are compared by real path, so a root reached through a symlink still holds its entries;
  the rest of the entry is kept as written, so a committed symlink is read by its own name (and is
  the same config as a script's `-p` of that name), a case-only misspelling names no git content on
  any volume, and an entry through a `node_modules` link is under `node_modules`. Each entry joins
  the walk of the analysis root that holds it (the deepest), after the invoked configs, once, in
  list order. One under no analysis root
  refuses `TSCONFIG_DECLARED_OUTSIDE_ROOT`; one that is not git content (absent, gitignored, under
  `node_modules`) refuses `TSCONFIG_DECLARED_MISSING`. The data instance must read it as `jsonc`: a
  name the default `**/tsconfig*.json` route misses needs a `resources.extractors.data.jsonc` glob,
  or the family refuses `DATA_REQUEST_UNROUTED`. A run naming no `tsconfig_*` or resolved import
  graph relation never reads the list.

  ```yaml
  resources:
    typescript:
      configs: [./packages/lib/tsconfig.build.json]
  ```
- **As TypeScript parses it, over git content.** Array `extends`, `${configDir}`, default and
  implicit excludes, extension priority and dot directories behave as in tsc. A file exists only
  when it is git content. Under `node_modules` only a declared workspace member exists, as an
  isolated (pnpm) install presents it: `<D>/node_modules/<name>` links to the member `<name>` names
  (its `workspace_dependencies.targetPath`) when the workspace manifest in directory `D`, the root's
  included, declares `<name>` in any dependency field, whatever its protocol, so a config reaches it
  from `D` or any directory below. The link is read as the member's own git content, and every path
  answered names the member, never the `node_modules` spelling; a `node_modules` below a link is not a
  link. An `extends` into any other package is a parse error. The links come from the workspace
  relations, so a `tsconfig_*` statement also runs the workspace step (its relations are published
  only when named), and a root whose workspace step refuses has no links. A literal `files` entry, or an `include` entry with no `*` or `?`, naming a path
  that is not git content is not a member and is one `TSCONFIG_REACHES_OUTSIDE_GIT` condition
  (`kind` `files-entry` or `include-entry`, `reached` the path).
- **Limits.** A generated or built (gitignored) file is never a member, even where tsc would compile
  it. A tracked directory symlink is not walked. Extension priority against an ignored sibling can
  differ from tsc (`x.js` tracked under `allowJs` beside an ignored `x.ts`). A wildcard reaching
  into ignored content is not reported. `baseUrl` is what TypeScript 6.0 parses; TypeScript 7
  removes it.
- **Refusal.** A demanded config, or one in its chain, that cannot be read (unrouted or excluded:
  `DATA_REQUEST_UNROUTED`; a file with no rows: its own code), that TypeScript parses with an error
  (`TSCONFIG_PARSE_ERRORS`, TS18003 included), or that reaches outside the analysis root
  (`TSCONFIG_EXTENDS_OUTSIDE_ROOT`, `TSCONFIG_INPUTS_OUTSIDE_ROOT`, `TSCONFIG_REFERENCE_OUTSIDE_ROOT`,
  `TSCONFIG_INVOKED_OUTSIDE_ROOT`), or a declared config under no root or not git content
  (`TSCONFIG_DECLARED_OUTSIDE_ROOT`, `TSCONFIG_DECLARED_MISSING`) refuses all eight relations, the code leading the message:
  `RUN_INCOMPLETE` when a file was refused this run or the parse was stopped by a limit of the run
  (time, heap) or its worker died, `INPUT_UNREADABLE` otherwise. One config is enough, such as one whose `include` matches no file
  (TS18003), on which `tsc` itself fails: a relation that left its files out would let a check pass over them. The resolved import graph is
  refused with it. `git_content`, `ts_imports` and the `data__*` relations still answer. Every code:
  [validation-codes.md](../../../docs/validation-codes.md#data-instance-codes).

The configs each compiling script builds, and how many root files each has:

```bash
vat resources query "SELECT i.path, i.script, i.config, count(f.path) AS files FROM tsconfig_invocations i LEFT JOIN tsconfig_files f ON f.root = i.root AND f.config = i.config GROUP BY i.root, i.path, i.script, i.segment, i.ordinal"
```

**Resolved import graph relations**: what TypeScript resolves each module reference to, under each
config the `tsconfig_*` family demands (the configs the scripts compile and their `references`
closure; no other). Read only when a statement names one; each config's answer is kept in the
projection store and computed again only when something it read changed, by the
TypeScript VAT ships, over the `ts` instance's rows, the workspace relations and `git_content`;
nothing is read from disk. **Not a runtime claim:** this is the compiler's and the editor's view
(the `types` condition, declaration files, `paths`, the config's options), not what Node or a
bundler loads. A package whose `exports` offers only `{ types, import }` resolves here under
`require` mode, while Node fails.

| Relation | Key | Columns |
|---|---|---|
| `ts_import_targets` | `root`, `config`, `path`, `ordinal` | `kind`, `specifier`, `mode`, `targetKind`, `target`, `package`, `pathsMatched`, `redirected` |
| `ts_program_files` | `root`, `config`, `path` | `distance`, `reachedOnly` |
| `ts_import_conditions` | `root`, `config`, `path`, `ordinal`, `code` | `message`, `pinnedMajor`, `declaredMajors`, `manifests` |

- **Which references.** `ordinal` is the reference's `ts_imports` ordinal, so a check joins the two
  on `(root, path, ordinal)` for lines and bindings. A `ts_imports` row has a target row exactly
  when TypeScript's program would collect it: a static `import`, `export` or `importEquals` at
  module scope with a string specifier (inside a `declare module` body only in a file that is not a
  module, and only for a non-relative specifier); an `ambient` row in a module file (an
  augmentation); a `dynamic` import with a string-like specifier; a `require` in a JavaScript file
  with one string-like argument; an `importType`, `jsdocImport` or `jsdocImportType`; and the three
  `/// <reference>` forms. `createRequire`, a `require` in a TypeScript file, a `nested` static
  import, a template specifier on a static import, an import inside an augmentation and an
  `ambient` name in a script file have none; read `ts_imports` for them. Imports TypeScript
  synthesizes (`tslib` under `importHelpers`, `<jsxImportSource>/jsx-runtime`) and the automatic type
  directives of `types` and `typeRoots` are no rows.
- **`targetKind`**, one meaning each: `file` (resolved into git content, not through a workspace
  link); `member` (resolved through a workspace link into a member, after the output map);
  `memberUndeclared` (a bare specifier naming a workspace member that neither the file's owning
  manifest nor a workspace manifest above it declares, so no link exists); `external` (a bare
  specifier that is no workspace member and that no `paths` key matches: third-party code is never
  git content, so only its name is known, never its files; also a `file:` or `link:` dependency, a bundler's alias, and a name in
  your own scope that no member has, such as a package since removed); `builtin` (unresolved, and `node:`
  prefixed or a builtin of the running Node); `lib` (a `/// <reference lib>`); `outputUnmapped`
  (resolved to a path under an emitting config's output directories, or its `outFile`, that no
  demanded config's output map holds, such as a bundle; `target` is that path when git has the file); `unresolved` (resolution failed for a
  relative, absolute, `#` or `paths`-matched specifier, or through a link: the file is not there, or the compiler does not read it, as a stylesheet or an image). An unresolved reference
  is a row, never a refusal. `target` is the git-content path, or null.
- **`mode`** is what TypeScript's mode selection answered (`import` or `require`; null for
  `/// <reference path>` and `lib`), so a dynamic `import()` in a CommonJS-format file is `import`
  and a `resolution-mode` attribute overrides. `pathsMatched` is whether a `paths` key of the config
  matches the specifier, by TypeScript's own matcher. `package` is as in `ts_imports`.
- **Workspace members** are linked by the rule the `tsconfig_*` relations use (above), so whose
  declarations decide `member` is the importing file's owning manifest (the nearest
  `workspace_packages` directory holding it) and every workspace manifest above it. npm, yarn and
  bun hoist every member to the root `node_modules`, so under them a file can import a member its
  manifest does not declare and the install still resolves it: that reference is `memberUndeclared`
  here. A `member` target is a leaf: it is recorded and not followed, and the member's own files
  belong to the member's own demanded config, when it has one. A member no script-invoked config
  compiles (a source-only internal package whose `exports` name its `.ts` sources) is in no
  program: its files have no `ts_program_files` row and no target rows under any config, though
  tsc compiles them as part of every program that imports the member. So is a `file` target that is a root file of a
  project in the config's `references` closure: it stays `file`, with its source as `target`, and
  the walk stops there, since tsc puts that project's declaration output in the program instead.
  A config's own root file that is also a referenced project's root file is swapped the same way, so
  it has a `tsconfig_files` row and no `ts_program_files` row.
- **The output map.** A member's `exports` usually name built output (`./dist/index.js`), never git
  content. TypeScript's own `getOutputFileNames` maps every input of every emitting demanded config
  (no `noEmit`, no `outFile`) to its outputs, and a resolved output path is replaced by its source
  (`redirected`). The layout is the vendored TypeScript's: at 6.0 an unset `rootDir` is the
  directory holding the config (`outDir: dist` with `include: [src]` writes `dist/src/a.js`), where
  TypeScript 5 used the common directory of the inputs. Its inputs are git content only, so a config
  whose inputs include generated files can map differently from tsc on a built tree. Git content
  under an emitting config's output directory is `outputUnmapped` when no input maps to it, so a
  config whose `outDir` is its own directory (`.`) makes every file there `outputUnmapped`. An output
  with two sources is `unresolved` with a `TS_OUTPUT_REDIRECT_AMBIGUOUS` condition. A `file`
  target the map redirected (a relative or `paths` import into another project's output directory,
  with no project reference) is a leaf like a `member`: tsc reads that output, so the source is
  the other project's and is not walked under the importing config.
- **`ts_program_files`** is each demanded config's program within git content: its root files
  (`tsconfig_files`, `distance` 0) and every file a chain of `file` targets reaches (`distance` the
  shortest chain, `reachedOnly` true) that tsc adds to its program. A `file` target tsc resolves
  and does not add keeps its row and is no program file: a `.js` or `.jsx` file without `allowJs`,
  a `.tsx` file without a `jsx` setting, an augmentation's target (any resolution diagnostic
  TypeScript's `getResolutionDiagnostic` reports). The walk starts from root files only, so a
  file the program loads through the `types` option or an automatic type directive, and every file
  reachable only from such a file, is no program file and has no target rows; tsc's program holds
  them. A config's target rows are the references of exactly its program files, so they leave
  those files out too. Under
  `noResolve` module references still get target rows, but the walk follows none, and
  `/// <reference path>` and `types` directives have no row.
- **`ts_import_conditions`** holds `TS_OUTPUT_REDIRECT_AMBIGUOUS` (at the reference) and
  `TS_VERSION_SKEW` (one row per root, `config`, `path` and `ordinal` null, when a manifest declares
  a `typescript` major other than VAT's), each a value, never a refusal:
  [validation-codes.md](../../../docs/validation-codes.md#data-instance-codes).
- **Refusal.** The `tsconfig_*` family's refusal refuses all three, under its code. So does a file a
  program reaches that is not routed as `ts` (`DATA_REQUEST_UNROUTED`: unrouted, `exclude`d or under
  `node_modules`) or that has no rows (its own code), and a `package.json` TypeScript reads that has
  no rows, each naming the config, the file and the remedy.

Which files import a workspace member their manifest does not declare:

```bash
vat resources query "SELECT path, specifier, config FROM ts_import_targets WHERE targetKind = 'memberUndeclared'"
```

`changed_files` lists what THIS CHANGE touched: the working tree (staged or not) plus untracked,
non-ignored files, snapshotted as one git tree (the snapshot the projection itself takes) and
diffed once against the merge base of `--base` and `HEAD` (`git merge-base --all <ref> HEAD`) —
GitHub's "files changed", so a branch behind its base never lists what the base moved since. Paths
are kept under the project root, relative to it. Because both sides of every move are in the
snapshot, a move is `renamed` whether or not it was `git add`ed; a copy is `added`; a file removed
from the index but unchanged on disk (`git rm --cached`) is no row. A rename across the root's
boundary is seen from inside: renamed in is `added`, renamed out is `deleted`. A submodule, or a
nested repository with a commit, is one row naming its directory, listed when the commit it records
moved; its files are its own. A conflicted file mid-merge is listed as it stands on disk, conflict
markers and all — the snapshot is the working tree. The snapshot reads a file marked
assume-unchanged, or marked skip-worktree and present on disk, as it stands, and takes an untracked
file a sparse checkout's definition leaves out. Two flagged states refuse the relation, naming the
file and the fix: a skip-worktree file deleted from disk outside a sparse checkout (git would hide
the deletion), and a skip-worktree file on disk inside a directory a sparse index holds collapsed
while `sparse.expectFilesOutsideOfPatterns` is true (git would hide an edit to it). A statement reading it is refused with the fix —
never answered with an empty relation — and the refusal code says whose fault it is:

| Cause | Fault (`kind`) | Code |
|---|---|---|
| no `--base` | `base` | `USAGE_INVALID` |
| a ref that names no commit | `base` | `USAGE_INVALID` |
| a ref that shares no history with `HEAD` in a full history (no merge base) | `base` | `USAGE_INVALID` |
| a ref with more than one merge base with `HEAD` (a criss-cross history: pass one of them) | `base` | `USAGE_INVALID` |
| git not found on `PATH` | `git-failed` | `BACKEND_UNAVAILABLE` |
| git out of time, or more output than VAT reads (compare against a nearer base) | `git-failed` | `BACKEND_UNAVAILABLE` |
| a snapshot that fails for a cause git does not state, or whose second attempt times out | `git-failed` | `BACKEND_UNAVAILABLE` |
| not inside a git working tree (a bare repository and a directory inside `.git` included) | `repository` | `INPUT_UNREADABLE` |
| no commits yet, or a git that cannot resolve `HEAD` | `repository` | `INPUT_UNREADABLE` |
| a shallow clone cut off before the base and `HEAD` meet (no merge base, shallow) | `repository` | `INPUT_UNREADABLE` |
| a shallow clone whose history may hide a nearer merge base (`fetch-depth: 0`, or `git fetch --deepen=<n>`) | `repository` | `INPUT_UNREADABLE` |
| a partial clone missing blobs the diff needs (`git fetch --refetch`) | `repository` | `INPUT_UNREADABLE` |
| a snapshot git refuses, its `fatal:`/`error:` quoted (a nested repository with no commit, an object it cannot write, a clean filter that fails) | `repository` | `INPUT_UNREADABLE` |
| a directory under the root git cannot list (fix its permissions, or ignore it) | `repository` | `INPUT_UNREADABLE` |
| a file under the root git cannot read | `repository` | `INPUT_UNREADABLE` |
| a skip-worktree file deleted from disk outside a sparse checkout (`git update-index --no-skip-worktree`) | `repository` | `INPUT_UNREADABLE` |
| a skip-worktree file on disk inside a directory a sparse index holds collapsed, files expected outside the patterns (`git config --unset sparse.expectFilesOutsideOfPatterns`) | `repository` | `INPUT_UNREADABLE` |
| a filesystem that folds case whose `core.ignorecase` is not true (`git config core.ignorecase true`) | `repository` | `INPUT_UNREADABLE` |
| on such a filesystem, a changed path, or a rename's old side wherever its new side lands, spelling the root in another case or Unicode normalisation | `repository` | `INPUT_UNREADABLE` |
| a path under the root that is not UTF-8 | `repository` | `INPUT_UNREADABLE` |
| a listing git returned that VAT cannot read | `repository` | `INPUT_UNREADABLE` |

A statement defining a CTE named `changed_files` is refused as `USAGE_INVALID` too, with or without
`--base`. So is one that uses `changed_files` as a bare alias with no `AS` (`FROM resources
changed_files`) and is run without `--base`: a known over-match — the relation is detected by name,
so spell the alias with `AS`, or name it something else. The exit code does not tell these apart — the code does: `vat
resources query` exits 2 with it as `error.code`; `vat resources check` and `vat validate` report
`RESOURCE_CHECK_BROKEN` (exit 1) on the checks that read it, with it as the finding's
`reason.refusal`. `--base` is read only when a statement names `changed_files`; otherwise it is
accepted and unused.

**Output:** the shared report envelope on stdout — YAML, or JSON with
`--format json` (schema: `packages/cli/schemas/resources-query.json`):
- `examined` — resources in the population the statement ran over (the tracked
  tree), never the rows it selected
- `data.columns` — the result columns, in order, even when no row was selected
- `data.rows` — the selected rows, exactly as SQLite holds them
- `data.population` (`derived` | `store`), `data.populationSecs`,
  `data.lensSecs`, `data.lensesEvaluated` — where the population came from and
  what it cost; `data.boundsStatement` / `data.limits` when a bounded lens ran
- `data.lensPopulation` (`none` | `store` | `derived`) — the same tell for the
  lenses the statement named: `none` when it named no lensed relation, otherwise
  whether every lens population was a store hit
- `data.maps`: for each [map](#maps-rows-of-your-own) the statement reaches, how many `files` it read and
  how many it `dropped` for their kind, by extension. Absent when it reaches none.
- `data.reduces`: for each [reduce](#reduces-rows-from-rows) the statement reaches, its `state` (`ran`), `rowsIn`, the rows it
  was given, `rowsOut`, those it gave, and the `secs` it took. Absent when it reaches none.
- `data.typescriptVersion`: the version of VAT's TypeScript that answered the
  `tsconfig_*` relations or the resolved import graph; present only when it ran

**Exit Codes:** derived from the published document.
- `0` - The statement ran over a populated tree — zero rows is an answer, `ok`
- `1` - The population was empty (`RESOURCE_CHECK_BROKEN`), or a routed `data` or `ts` file, or a file of a map the
  statement reaches, has no rows (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`, `MAP_FILE_NO_ROWS`; the answer is still published)
- `2` - The statement was refused (`USAGE_INVALID`: not a query, a second
  statement, an unbound `?`, a name the projection lacks), a derived relation it reads could not
  be evaluated (under that relation's own refusal code, above), a map or [reduce](#reduces-rows-from-rows) it reaches has no
  rows to give (under that one's code), or any map's or reduce's module file is not there (`CONFIG_INVALID`), `[path]` names no directory,
  or the crawl failed

**Example:**
```bash
vat resources query 'SELECT path FROM resource_realizations LIMIT 5' --format json | jq '.data.rows[].path'
```

### vat resources check [path]

**Purpose:** Run VAT's built-in checks and every SQL assertion declared under
`resources.checks` against this tree's resource projection.

**Options:**
- `[path]` - Project root to check (defaults to the current directory)
- `--check <name>` - Run only this check, by its built-in name or its key in `resources.checks`. Repeat it to run
  several in one run (`--check a --check b`).
  It costs what that check costs and answers as in a full run, but broken data and TypeScript files
  (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`) and routing problems are reported only for an instance the
  check reads. So a passing `--check` run does not say a full run passes, and stderr says so
- `--base <ref>` - The ref whose merge base with HEAD `changed_files` compares this tree with. A check reading
  `changed_files` without it fails as `RESOURCE_CHECK_BROKEN` naming the fix; other checks are
  unaffected. `vat validate --base <ref>` forwards it to its checks phase
- `-v, --verbose` - Print warning and info findings on stderr too; errors are always printed there
- `--budget <seconds>` - Kill the run if it goes this long without completing a unit of work
  (default 300; `0` removes the bound)
- `--format <format>` - `yaml` (default) or `json`
- `--debug` - Enable debug logging

**Output:** the shared report envelope on stdout (schema: `packages/cli/schemas/resources-check.json`);
each finding also as a `location:line: severity: message [code]` line on stderr.
- Every finding one check produced — its violations, and `RESOURCE_CHECK_BROKEN` or
  `RESOURCE_CHECK_EXAMINED_NOTHING` about it — carries `check: <name>`. A finding about the whole
  run (an empty corpus, no check ran, an interrupted run) carries none.
- A declared check's violation carries `evidence`: the row's columns other than the reserved ones,
  in the order SQLite returned them, values as SQLite returned them (a BLOB, or a non-finite number
  such as `Infinity`, as the text the message shows — so JSON and YAML agree). `path` is evidence
  only when its text is no location (below); then the finding has no `location`.
- A check whose rows could not be read carries `reason` on its `RESOURCE_CHECK_BROKEN` finding:
  `{column, value, row, allowed}` — the reserved column, its value as `evidence` renders it, the
  first bad row (1-based), and what the column may hold. One whose `examined` statement returned no
  count carries `{statement: "examined", rows, columns?, value?, allowed}` (below). A statement that
  failed carries none — unless it read a derived relation that refused (`changed_files` without
  `--base`, say): then `{refusal: <code>}`, the code `vat resources query` exits with for it, and a `location`
  when the refusal is about a file of the project (the config a `tsconfig_*` refusal leads with).
- Two cross-field rules hold for every finding: `evidence` only on one that names its `check`, and
  `reason` only on `RESOURCE_CHECK_BROKEN`. The document is re-parsed against its schema before it
  is published, and the committed JSON Schemas (`resources-check.json`, `orchestrator.json`) carry
  both rules — and every finding's own, a `column` only beside its `line` — as
  `anyOf: [{not: {required: [key]}}, <rule>]` (`presenceImplies`), never as `if`/`then`, so a
  consumer validating against them refuses what the run refuses.
- `data.checks[]` — one entry per check that ran: `name`, `durationSecs`, `rows`, and `broken`,
  `builtin`, `examined`, `allowEmpty`, `examinedNothing: true` and `nearMisses` when they apply
  (below).

**Exit Codes:** `0` no error-severity check violated, `1` one was (or nothing was checked:
`RESOURCE_CHECK_BROKEN`), `2` the run could not do its job.

**Reserved row columns.** A check's statement selects its violations, one finding per row. Four
column names are reserved and matched exactly (case-sensitive); every other column is the finding's `evidence`. The
message lists all of them, the reserved ones too:

- `path` — text, the finding's `location` when it is one: a non-empty relative path with `/`
  separators inside the root (not the root itself, no leading `/` or `\`, no drive, no UNC path,
  no `..` that climbs out, and no other `\` on Windows, where it is the separator), published in
  its normalised form (`docs/../a.md` is the location `a.md`). Text that is no location — absolute, climbing, empty — gives
  a finding with no location and keeps the value as `evidence.path`: the projection's own relations
  hold such values (`roots.path` is absolute; `realization_conditions.path` is `../`-prefixed for an
  outside-root closure reference), and a check over them reports at its declared severity. A value
  that is not text (a number, a BLOB) fails the check as `RESOURCE_CHECK_BROKEN`. NULL or absent:
  no location and no evidence entry.
- `finding_severity` — that row's severity, exactly `error`, `warning` or `info`; NULL or absent
  means the check's declared severity. A `resources.validation.severity` override on
  `CUSTOM:<name>` replaces the severity of EVERY row of that check — raising a row's `info` as
  well as lowering its `error`.
- `finding_line` — the finding's 1-based line; NULL or absent omits it.
- `finding_column` — the finding's 1-based column within `finding_line`; it requires a line.

Any other value in a reserved column fails the check as `RESOURCE_CHECK_BROKEN` — "ran and selected
N rows, but row R's finding_severity = "high" is not one of error | warning | info" — and its entry in
`data.checks` carries `broken: true` with `rows`. A column that nearly names a reserved one — the
same once case and every `_` are removed (`Finding_Line`, `findingSeverity`), or the bare
`severity`, `line` or `column` — gets one stderr warning per check, stays evidence, and is listed
as the statement spelled it in that check's `data.checks` entry as `nearMisses: ["Finding_Line"]`
(absent when there is none). It is read from the statement's columns before the statement runs, so
it is listed however many rows the check selected — none included — whether or not they could be
read, and on a check that threw as it ran.

No projection relation has a column named `finding_severity`, `finding_line` or `finding_column`,
so `SELECT *` or a join never sets one: a table's own `severity`, `line` or `column` is evidence
(and, as a near miss, warned about).
Place a finding by aliasing deliberately — `SELECT r.path, b.line AS finding_line FROM …`.
`path` is different: many relations carry one, and a `SELECT *` over a join of two of them returns
two `path` columns, of which a row keeps only one — the rightmost. Name the `path` you mean
(`SELECT r.path, …`), or the finding is placed at whichever relation the join listed last.

A finding with a `line` but no usable `path` prints its coordinates after the message, never as a
prefix: `error: <message> [<code>] (line 3, column 5)`.

**What a check examined.** Zero rows is a check's pass, so zero violations over a thousand files and
zero violations over nothing read the same — and the run's `examined` counts the whole population,
which one check whose `WHERE` matches nothing hides behind. A check states its own denominator with
`examined`, a second statement returning ONE count of what the check ranged over — exactly one row
with one column holding a non-negative integer, as `SELECT COUNT(*)` returns:

```yaml
resources:
  checks:
    skills-have-owners:
      description: Every skill names an owner
      sql: SELECT path FROM resource_realizations WHERE path LIKE 'skills/%' AND path NOT IN (…)
      examined: SELECT COUNT(*) FROM resource_realizations WHERE path LIKE 'skills/%'
      # allowEmpty: true   # only if zero skills is a legitimate answer
```

- Any other result — no row, several rows or columns, NULL, text, a negative or a fraction — fails
  the check as `RESOURCE_CHECK_BROKEN` with `reason: {statement: "examined", rows, columns?,
  value?, allowed}`: how many rows came back, how many columns when one did, and the value when
  exactly one cell did. Its entry carries `broken: true` with `rows` and no `examined`.

- Its count is published on the check's `data.checks` entry as `examined`. The key is present
  exactly when the check declares `examined` and that statement completed, or reaches a map and declares none — absent on a check that
  declares none (and on every built-in), absent rather than `0` when it did not finish.
- `examined: 0` fails the run as `RESOURCE_CHECK_EXAMINED_NOTHING` (error, exit 1, not overridable),
  naming the check in its `check`; the check's own violations are still reported beside it. The
  check's entry then carries `examinedNothing: true` — present exactly when that finding is, so
  `jq '.data.checks[] | select(.examinedNothing)'` lists the same checks the findings name.
- `allowEmpty: true` declares that zero is legitimate: no finding, and every entry of that check
  publishes `allowEmpty: true` whatever it counted, so the exemption is visible in every report.
  `allowEmpty` without `examined` is refused when the config loads.
- The examined statement follows every rule `sql` does, names derived relations the same way, is
  timed into the check's `durationSecs`, and is bounded by `--budget` like any statement. If it
  fails, the check is `RESOURCE_CHECK_BROKEN`, its entry carries `broken: true` with `rows` and no
  `examined`, and none of its rows are reported.
- A run killed by `--budget` (or dying) after a check completed broken still publishes that check's
  `RESOURCE_CHECK_BROKEN` as a completed run does — message, `check` and `reason`. One killed
  during its examined statement is `broken` with `rows`, but its `durationSecs` covers only the
  violations statement (the unfinished one cannot be charged) and its message says the run stopped.
- A check that did not run at all is absent from `data.checks` (or `broken` without `rows`), so
  "examined 0" and "not run" never look alike.
- **A check that reaches a [map](#maps-rows-of-your-own) and declares no `examined`** gets VAT's own count:
  the files each of its maps gave an answer for, an empty one too, summed over the maps; a file a map failed on is not counted. A map it reaches only through a
  [reduce](#reduces-rows-from-rows) counts too. Its entry then carries `examinedByMaps: true`. A declared `examined` wins.
  VAT's own count does not see a `rows` statement that selects nothing: declare `examined` over the reduce's input, selected the same way. Its own table serves only if it holds what was looked at, not just what was found.
  A check that reaches a reduce with no map below it gets no count, as any check that reaches no map.
- **A null passes.** A row on which the `WHERE` is null is not selected, and `=`, `<>`, `NOT` and `IN` over a null are null. Over a column that can be null write
  `IS NOT 'x'` or `(...) IS NOT TRUE`, and give `NOT IN` no list that can hold a null: with one it selects nothing.
- **Files a rule should read and does not.** `examined` does not show them while other files are read. This check reports each: a name in another case (`up.JSON`), a symbolic link, a credentials
  file, one that does not parse. For a map, read `<map>__routes` in place of `data__routes`:

  ```sql
  SELECT path FROM git_content
  WHERE lower(path) GLOB 'schemas/*.json' AND (root, path) NOT IN (SELECT root, path FROM data__routes WHERE state = 'facts')
  ```

  Write the pattern in lower case; its `*` crosses folders. A file in a submodule is not in `git_content`, so it is not reported. A map that keeps no text is given credentials files, so they are not missing there.
- ⚠️ `examined` is optional, so a check that declares none can pass over an empty population and
  nothing refuses it. Declare it on every check; a consumer that needs the guarantee can require an
  `examined` key on each `data.checks` entry that is neither `builtin` nor `broken`.

**One population for both statements: `with`.** `examined` is a statement of its own, so it cannot
see a CTE defined in `sql`. Put the CTEs in `with` instead, without the `WITH` keyword, and VAT
prepends `WITH <with>` to both `sql` and `examined`:

```yaml
resources:
  checks:
    package-manifests:
      description: A package manifest breaks a rule
      with: pop AS (SELECT path FROM data__routes WHERE state = 'facts' AND path LIKE 'packages/%')
      sql: SELECT path FROM pop WHERE …
      examined: SELECT COUNT(*) FROM pop
```

- A statement with its own leading `WITH` is merged: `WITH <with>, <its own CTEs> …`. The result is
  `WITH RECURSIVE` when either side is; `with` may begin with `RECURSIVE`.
- The composed statements are what run, so every rule above applies to them; a finding or `reason`
  that quotes a statement quotes the composed one.
- Refused when the config loads (`CONFIG_INVALID`, naming `resources.checks.<name>.with`): `with`
  that begins with `WITH`, holds no definition, or holds anything but `name [(columns)] AS [NOT]
  [MATERIALIZED] (…)` definitions separated by commas; and a CTE name defined both in `with` and in
  a statement's own `WITH`.

The same applies when the checks run as the `checks` phase of `vat validate`: its findings are
these findings, `check` and `evidence` included, and the phase's `data.checks` is this list.

## Configuration

Place `vibe-agent-toolkit.config.yaml` at project root:

```yaml
resources:
  include:
    - "docs/**/*.md"
    - "skills/**/README.md"
  exclude:
    - "node_modules/**"
    - "**/test/fixtures/**"
  # Optional: per-code severity overrides (keys are validation codes,
  # values are error | warning | info | ignore). External-URL findings
  # default to `warning` (non-fatal), so a dead external link won't fail
  # the build unless you raise its severity here.
  validation:
    severity:
      EXTERNAL_URL_DEAD: ignore        # don't fail the build on dead external links
      FRONTMATTER_SCHEMA_ERROR: error
```

**Dot-directories are scanned.** `**` traverses path segments beginning with a
dot, so the default `**/*.md` reaches `.claude/`, `.github/` and the like — as do
your own patterns. Visibility is decided by git and by `exclude`, never by a
leading dot. To keep a dotted tree out of the scan, exclude it by name:

```yaml
resources:
  exclude:
    - ".claude/worktrees/**"
```

**Which files become data rows** (`resources.extractors.data`). With no block, every
`**/package.json` is read as `json`, every `**/tsconfig*.json` and `**/jsconfig*.json` as `jsonc`,
every `**/pnpm-workspace.yaml` as `yaml`, and every `**/.npmrc` as `ini`. A block adds to or
overrides that:

```yaml
resources:
  extractors:
    data:
      include: ['tools/waivers.json', '.github/workflows/*.yml'] # more files, routed by extension
      jsonc: ['**/turbo.json', '.vscode/*.json'] # read as JSONC whatever the extension
      exclude: ['**/test/fixtures/**']          # never read, defaults included
```

One variant per path, decided in this order: `exclude` removes it; an `.npmrc` is `ini`; a
`jsonc` glob makes it `jsonc`; a default names its variant; an `include` glob that matches it routes it by extension
(`.json` as `json`, `.jsonc` as `jsonc`, `.yaml` and `.yml` as `yaml`, `.jsonl` and `.ndjson` as
`jsonl`; any other extension is not routed). Every glob here is case-sensitive: `data/*.json` does not match `data/a.JSON`, and nothing reports that file. Only the extension's own case does not count, so `data/*`
routes it as `json`. A check can list the [files a rule should read and does not](#vat-resources-check-path). A `jsonc` glob that matches a `package.json` makes the workspace step read its `jsonc` rows,
with a `WORKSPACE_READ_AS_JSONC` condition, since package managers read it as strict JSON. Patterns are
anchored at the project root and match dot directories; `**/node_modules/**` is never read. The
block is strict: an unknown key is a config error. A declared block that routes no file in the tree
refuses a statement naming a `data__*`, `workspace_*` or `tsconfig_*` relation (`CONFIG_INVALID`). An `include` glob that matches
no `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file in the tree, while the block routes other files, does not refuse: `vat
resources check` reports it as a `DATA_INCLUDE_GLOB_INERT` warning naming the glob, and `vat
resources query` writes the same finding, with its code, to stderr when its statement names a
`data__*`, `workspace_*` or `tsconfig_*` relation; `resources.validation.severity` resolves it in both, so `ignore` silences it.
`allowEmpty: true` excuses both: one key, two meanings, so setting it for an empty block also
silences a mistyped `include` glob. Only `true` is accepted.

**Credentials files of the named kinds are never stored as data rows**, whatever glob matches them,
because the rows live in the projection store under the cache root, which CI caches. The rule is
built in and runs after the order above. The list is closed and matches by the names of
the file and of the folders it lies in, case-insensitively, at any depth; it is not a guarantee. A secret in a file under any other name
(a `secrets.yml`), or a hard link to a listed file (a name check cannot see
one), is routed like any ordinary file, so keep secrets out of files a glob routes. These kinds are
not routed at all, wherever they lie, so in a project that is itself in a folder named `.docker` its
`config.json` is not. The folders are those of the project's real path and of the path given to the
command as its argument. VAT does not see the name of a link in the middle of a chain, nor, except on Windows, of one reached by `cd` or `--cwd`: give the path
as the argument where the command takes one, or list the file under `exclude` (for maps, `resources.unmapped`). Nothing else of a listed
file's text is stored either: no reference, heading, frontmatter or TypeScript fact, of a `.env.md` or a `.env.ts` as of a `.env`. Its path and size are, its
`contentKey` starts `withheld.`, and `blob_conditions` says so with one `BLOB_TEXT_WITHHELD` row, which is no finding. A document or script left unread is named by a warning (`DOCUMENT_WITHHELD`, `TS_CREDENTIAL_FILE_NOT_ROUTED`), and a listed file is refused as a schema. A link to it is still checked, an anchor into it is
not, and an import of it resolves. A known limit: a URL's login or query in a file that is not on the list is stored as written, in the store and in the parse cache, because a link check needs the real URL to ask it (`https://user:token@host/`, `?sig=...`). Keep such URLs out of files VAT reads; after one is removed and its token revoked, `vat cache clear` removes what was stored. The kinds: `.yarnrc`, `.netrc`, `_netrc`, `.git-credentials`, `.pypirc`, `.env`, `.env.*`, `*.env`, `.envrc`, `.docker/config.json`, `.dockercfg`, `.config/gh/hosts.yml`, `.config/gh/hosts.yaml`, `.aws/credentials`, `.kube/config`, `kubeconfig`, `kubeconfig.yaml`, `kubeconfig.yml`, `*.kubeconfig`, `.pgpass`, `.cargo/credentials`, `.cargo/credentials.toml`, `.gem/credentials`, `.terraformrc`, `terraform.rc`, `*.tfvars`, `*.tfvars.json`, `*.tfstate`, `*.tfstate.backup`, `.ssh/**`, `auth.json`, `local.settings.json`, `credentials.json`, `client_secret*.json`, `*service-account*.json`, `application_default_credentials.json`, `.htpasswd`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.der`, `*.gpg`, `*.jks`, `*.keystore`, `*.ppk`, `*.crt`, `*.cer`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, `id_ed25519_sk`. An `.npmrc` is always read as variant `ini` through its key allowlist. A
`.yarnrc.yml` or `.yarnrc.yaml` is variant `yarnrc`: it is read as YAML and only these top-level
keys are kept: `checksumBehavior`, `compressionLevel`, `defaultSemverRangePrefix`, `enableGlobalCache`, `enableImmutableInstalls`, `enableScripts`, `enableStrictSsl`, `enableTelemetry`, `nmHoistingLimits`, `nmMode`, `nodeLinker`, `npmPublishAccess`, `npmPublishRegistry`, `npmRegistries`, `npmRegistryServer`, `npmScopes`, `packageExtensions`, `plugins`, `pnpMode`, `supportedArchitectures`, `yarnPath`. Any other key answers zero rows, so a check about one (`enableHardenedMode`,
`npmMinimalAgeGate`, `catalog`, `cacheFolder`) passes on nothing. Under a kept key every key starting
`npmAuth` is dropped at any depth, and so is any scalar or map key holding a URL with a password,
with a query string, or (other than an ssh or git+ssh URL, whose lone username names the ssh user
and is kept) with a username (`https://token@host`, `https:u:pw@host`), any value or key no URL parser accepts that holds an `@` or a `?` (unless it is wholly an npm package descriptor such as `left-pad@*` or `react@>=16 <18`, or is path-shaped such as `.yarn/plugins/@yarnpkg/plugin-x.cjs`, which is kept; an `npm:` alias descriptor such as `left-pad@npm:1` is dropped), a flow-collection key, a key
that is an alias, and any value aliasing a dropped one. A refused file is never parsed or stored; its bytes are hashed, as every file the run
reads is, to key it. Each one a glob would have routed is a `DATA_CREDENTIAL_FILE_NOT_ROUTED`
warning naming its path (its location, so
`resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED` can waive exactly one file), reported
as `DATA_INCLUDE_GLOB_INERT` is; `exclude` the path or waive it per path rather than overriding the
code's severity, which silences every credentials file. When the rule is why a declared block
routed no file, the `CONFIG_INVALID` refusal says so.

**If a broad glob already routed a `.yarnrc.yml`, or a file of one of these kinds** (a `.docker/config.json`, a
`*.tfvars.json`) in an earlier version, its secrets were stored in the projection store and may be in
a CI cache. Rotate them, delete the CI `actions/cache` entries earlier releases saved (a `vat cache prune` cannot reach
them), and run `vat cache clear` locally.

#### Maps: rows of your own

Take the first of these that can say the rule:

1. **SQL over rows VAT has:** what data files say (`data__values`), what scripts import and export (`ts_imports`, `ts_import_targets`,
   `ts__exports`), packages and files. An [allowance list](#an-allowance-list-whose-lines-must-still-be-needed) needs no more.
2. **[`vat:text-search`](#searching-text-vattext-search):** where a pattern stands, in any text.
3. **A map of your own:** the rule needs a file's structure, or a value out of its text.
4. **A [reduce](#reduces-rows-from-rows):** the answer is a way through many files, or is put together from several.

A map is a module of your repository that turns one file into rows, written with `defineMap` from
`vibe-agent-toolkit/authoring`. The README of `vibe-agent-toolkit` has [one for each kind of file](../../vibe-agent-toolkit/README.md#writing-a-map).
Name it in config, and `vat resources check` and `query` can read its tables:

```yaml
resources:
  maps:
    long_lines_raw:                      # lower snake case, two words or more, no `__`, not `vat_...`
      module: ./tools/long-lines.ts      # relative to this file
      include: ['src/**/*.{ts,tsx}']
      exclude: ['src/generated/**']
      parameters: { limit: 120 }
  unmapped: ['vendor/**']                # files no map gets
  checks:
    no-long-lines:
      description: Lines fit the limit
      sql: SELECT path, line AS finding_line, length FROM long_lines_raw__long_lines
```

The module is given the file's text or tree and its `parameters`, never its path. VAT adds `path` to each row, so a rule about where a file lies is SQL.

- **Tables.** Each table is `<map>__<table>`, with `root`, `path`, `variant` (the kind the module was
  given) and `seq` (from 0) before the columns the module declares; a boolean is 0 or 1. A column is `integer`, `real`, `boolean`,
  or `text` with a `max` of up to 1,024 UTF-16 units (`bounded(text, max)` cuts one) or a `oneOf` list; `nullable: true` lets it be null. `<map>__routes` has
  a row for each file the map was given: `root`, `path`, `blob`, `variant`, `state`, `code`.
  The map returns every table it declares, an empty one too.
- **Parameters** are declared like columns, or as a list, `{ type: 'list', of: { type: 'text' } }`; a `nullable` one may be left out of config and is
  then null. One error names every parameter that does not fit.
- **Files.** Git content only, outside `**/node_modules/**`; a symbolic link is not followed. A file in a
  submodule, or one git tracks that is not on disk, reaches no map, and no finding says so. `resources.extractors.*.exclude` does not reach maps, and
  `unmapped` does not reach `data__*` or `ts__*`.
  An `include` or `unmapped` glob that matches nothing is the
  [`MAP_GLOB_INERT`](../../../docs/validation-codes.md#map_glob_inert) warning; an `exclude` glob that matches
  nothing is not reported. Globs are case-sensitive, `exclude` and `unmapped` too: `data/*.json` does not match `data/a.JSON`, and nothing reports that file, so have a check list the [files a rule should read and does not](#vat-resources-check-path).
  Globs start at the project root, `src/**` for a folder, and any one that matches is
  enough, so one that starts with `!` is refused: use `exclude`. An `include` that lists packages misses the next one: the README has
  [a check that finds it](../../vibe-agent-toolkit/README.md#using-it).
- **Kinds.** The module's `input.kinds` says what it takes: `raw`, any file as text, or a file parsed: a data file, `json`, `jsonc`,
  `jsonl` or `yaml`, a script, `ts`, `tsx`, `dts` or `js`, or `markdown`. A path has the kind `data` would read it as (`tsconfig.json` is `jsonc`), `resources.extractors.data.jsonc`
  included. One thing differs: a collection's `mimeType` decides for a map, where `data` goes by the extension. So a `.json`
  file typed `text/markdown` is `markdown`, and a `.conf` typed `application/json` is `json`. A type VAT has no name for
  (`application/schema+json`, `text/yaml`) changes nothing, and neither does any type for a file on the `jsonc` list or one
  `data` reads by a default of its own, as `package.json`, `tsconfig*.json` and `pnpm-workspace.yaml`. A script typed as any script (`text/x-typescript` or `text/javascript`) keeps the kind its name gives. A script has the kind `ts` reads it as, its extension in lower case (`a.TS` is no script, only `raw`): `.mts` and `.cts` are `ts`, a
  declaration file is `dts` alone, and `.jsx`, `.mjs` and `.cjs` are `js`. `markdown` is every file VAT reads as Markdown,
  so `.txt`, `README` and `LICENSE` too: `kinds: ['raw']` alone still gives their text. A file with a kind whose bytes are not text arrives as `raw`, if the map lists that. A map that lists a file's kind
  gets it parsed, one that lists only `raw` gets its text, and a file of no kind it lists is counted and left out. An `include` glob
  whose files are all left out is the [`MAP_GLOB_KIND_MISMATCH`](../../../docs/validation-codes.md#map_glob_kind_mismatch) warning: `src/**/*.tsx` over `kinds: ['ts']`.
  One that gives the map any file is not reported, so `src/**/*.{ts,tsx}` gives no warning while it finds a `.ts` file: write two globs for one. `data.maps.<map>.dropped` counts every file left out, by extension, warned of or not. The path
  alone decides the kind, so a map cannot skip a script by its text before it is parsed: one that first looks for a word still has every script parsed,
  and fails for one that does not parse. For the text alone, list `raw` alone. A kind this version does not have breaks the whole map (`CONFIG_INVALID`), also for the files it could read.
- **A parsed data file** is `tree.documents`: one for JSON, one for each record or YAML document. A node has `type`, `start`, `end`
  and `value`, its plain meaning; an object also has `entries` and an array `items`, as written, so a repeated key shows twice. An entry is `{ key, value }`, both nodes, and its line is `positionAt(key.start).line`. An alias is
  an `alias` node. `nodeAt(node, 'a', 0)` finds a node by its path, `positionAt(node.start)` its line and column. The values are those
  of `data__values`, and a file `data` could not parse fails its maps with the same code. The row caps of `data` do not apply, but a YAML
  key that holds itself (`? &x [*x]`) is refused for a map, though `data` admits it.
- **A parsed script** is `tree`, TypeScript's own `SourceFile` with each node's parent, and `ts`, the functions that read one, as
  `ts.isCallExpression`. It is parsed as for `ts__imports`: by the TypeScript VAT ships, whatever version the project has, and a
  file with an error or with newer syntax fails its maps with `TS_PARSE_ERROR`. All of it is frozen: a write throws, and so does `tree.update`.
  `positionAt(node.getStart())` is a node's line and column. Take the types from `vibe-agent-toolkit/authoring`
  (`import { type ts }`), so that they are those of the trees. Test a list of the tree's with `Array.isArray`, and an error a `ts` function throws by its `name`: neither is `instanceof` the `Array` or `Error` of your module. TypeScript is loaded only when a script has no stored rows. There is no type checker: a map sees one file.
  `ts` has the tests of TypeScript 7.1, so not `isTypeAssertionExpression` (for `<T>value`, compare `node.kind` with `ts.SyntaxKind.TypeAssertionExpression`), `isStringLiteralLike`, `isParameter`, `isPropertySignature` or `isMethodSignature`, among others:
  compare the kind, `node.kind === ts.SyntaxKind.Parameter`. Walk with `node.forEachChild`; there is no `ts.forEachChild`.
- **What a name in a script refers to.** `declarationsOf(name)` gives what the file declares for it, imports included (an `ImportSpecifier`, a `NamespaceImport`, an `ImportClause` for a default import, or an `ImportEqualsDeclaration`): an empty list when
  it declares nothing the use needs (a type does not answer a value, nor `import type` a use that runs), and null where no scope decides.
  Where a file declares a name twice against the rules (`const fetch = 1; class fetch {}`), only the first is given. Plain JavaScript is read
  as strict code: a function in a block is not seen outside it. Of a `var` and a function with one name, only the function is given.
  A rule about a global asks `globalStatus(name)`, and skips a null: that is no use of a name the file could declare, but a member (`api.fetch`), a key, a label,
  a name in `export ... from`, or the name in a declaration (for that last one `declarationsOf` gives the declaration). A use gets one of three:
  - `hidden`: the file's own declaration hides the global, though its value may still be the global's (`const { fetch } = globalThis`).
  - `imported`: it is whatever the other module has under that name. Were that only a type or a `const enum` there, or a namespace
    of nothing else, the global could be used after all: this one file cannot tell.
  - `possiblyGlobal`: anything else and whatever is in doubt, so report it.

  VAT says `hidden` or `imported` only where its own reading of the file and TypeScript's agree; otherwise the answer is `possiblyGlobal`.
  Both are said of the file as written, and as TypeScript 6.0.3 emits it, for a program that compiles without errors, to CommonJS or ES modules for the
  targets ES2015 to ESNext. They do not cover System, AMD or UMD output, another compiler's or another version's, or a script that holds
  `<!--` or `-->`, which a browser takes for a comment. They rest on the forms of code VAT has tried, so they are no proof against code written to deceive.
  In doubt are, among others:
  - a use with a second declaration of the name near it that TypeScript could take for the one meant, as in
    `import { fetch } from 'm'; function get(a = fetch) { function fetch() {} }`;
  - a `declare`, a `const enum`, a class expression's own name, and any name inside `with`;
  - a `var`, function or `enum` at the top level of a file with no `import` or `export`. So a use of `var fetch = require('node-fetch')` is
    `possiblyGlobal`: a rule can allow it by the `require` in what `declarationsOf` gives ([an example](../../vibe-agent-toolkit/README.md#writing-a-map));
  - a namespace used as a value or in `import a = N`, and an enum's member used as a type (`let a: E.A`);
  - a name that TypeScript may move when it compiles for an older target: one that a pattern in a function's parameters declares, used
    elsewhere in those parameters (`({ fetch }, get = fetch) => get`), one that a `for...of` declares, used in what it goes over, and one that a script's top-level `catch` takes apart;
  - in a class with decorators, a type in a signature, unless a class or an `enum` of the file's own declares it;
  - an import in the key of a `declare` or `abstract` member (`@d declare [fetch]: string`).

  Compare the spelling first, then ask: the first question about a file parses it once more, and up to twice more when it is
  plain JavaScript or has no `import` or `export`. For a very large file that takes memory too, out of what one file may use.
  A use may lie inside its own declaration (`const next = () => next()`), so a map that follows `declarationsOf` into bodies puts them on a
  list and reads each later, once: one that reads them at once, and skips those it is in, loses rows without a word.
- **A parsed Markdown file** is `tree`, the standard `mdast` tree that VAT reads links and headings from: CommonMark with GitHub's extensions, and front matter
  as a `yaml` node, its text not parsed. No text is broken Markdown, so only a file nested too deep, or too large to parse in the time and memory a file has, fails. All of it is
  frozen. `node.position?.start.line` is where a node is written; a few nodes have no `position`, such as a link made of a bare `www.` address.
  `Root` and `Fence` are its types, from `vibe-agent-toolkit/authoring`.
- **`fences`** are its fenced blocks in order, those in lists and quotes too; an indented block is in `tree` alone. One never closed runs to the end of its list, quote or file. Each has `info`, the
  words after its opening marks, or `''`; `text`, without its last line break or the marks of a list or quote around it; `positionAt(offset)`, where a place in that text
  is in the FILE; and `parse(kind)`, which gives what a map of a file of that kind is given: `tree` and `nodeAt`, or `tree`, `ts`, `declarationsOf` and
  `globalStatus`. A place in what it gives counts from the start of the fence's text, so the fence's own `positionAt` takes it. An empty fence's
  `positionAt(0)` is the end of its opening line.
  `parse` takes the kinds of data and scripts; any other word throws, and the file fails, so turn `yml` or `typescript` into a kind yourself. It gives null when VAT
  could not read the text as that kind, as when it is nested too deep, not that the text is wrong: an excerpt is no whole file. An empty text is YAML without a document, and not null.
  In a fence that names no language, an answer proves little: `npm install` and `let a = 1;` are YAML texts, and `name: a` is YAML and also a TypeScript label. Choose which reading to
  trust, for one YAML only where the document is an object.
  A fence nested so deep that the parser runs out of stack fails every map that asked for it, even one that catches the error; other maps keep their rows. TypeScript is loaded only when a fence asks for a script.
- **Nothing runs that no statement reaches.** A map no check reaches, itself or through a reduce, is the
  [`MAP_UNUSED`](../../../docs/validation-codes.md#map_unused) warning.
- **A map no file reaches breaks the checks that reach it** (`CONFIG_INVALID`), whatever they say they
  examined; `allowEmpty: true` on the map excuses it. So does a module that cannot be used, of a map or a reduce: the run says so
  on stderr as that module ends its load, before it reads the tree. Other checks run. `vat resources query` ends there,
  or once it has read the tree when its statement also reads what the tree may refuse: `ts_*`, `tsconfig_*`, `workspace_*`, `git_content` or `changed_files`.
- **A file with no rows** fails the run as one `MAP_FILE_NO_ROWS`, naming every map it stopped, with the code in its message. Fix the map
  or the file, or keep it out with `exclude` or `unmapped`
  ([its codes](../../../docs/validation-codes.md#map-codes-of-one-file)).
- **Credential files** never reach a map that keeps free text: the list above, and `.yarnrc.yml`, `.yarnrc.yaml`,
  `.npmrc`, which only `data` reads. Exclude them, or have the map keep numbers, booleans and `oneOf` values only. A map of parsed files that
  does not list `raw` is never given `.yarnrc.yml`, or a data file, script or Markdown file on that list (`.env.ts`, `.env.md`), whatever it keeps: the file fails it. For such a file VAT withholds what the module's own
  error said.

`data.maps` in the report says how many files each map gave an answer for (`files`: an empty answer counts and so does one from the store, so it does not show what this run mapped; a file it failed on does not count), and how many config chose whose kind the
module does not take, by extension. A map's rows are kept in the projection store, as those of
`data__*` are, so a later run maps only the files that changed, and compiles no map when none did. An edit to a map's module, to what it
imports, to its tables or to its `parameters` maps that map's files again; so does another version of Node.

##### What a map may keep and use

Count before you design the tables. A file past a limit has no rows, and the error names it:

| Limit, for one file | |
|---|---|
| Free text: `text` columns without a `oneOf`, a text repeated in one table counted once | half the file's size, less its indentation and line breaks, and 256 bytes |
| Rows, all tables of the map together | 16,384, and 4 MiB as JSON |
| The file | 8 MiB, and 1,000 levels of brackets, counted before a map is run |
| Each file's run | 30 s, 1,024 MiB of heap, 4 MiB of stack |
| Loading the module | 30 s; with a `--budget` shorter than that, one that does not finish ends the whole run with exit 2 |

Two ways to stay below them: do not copy what VAT has rows of, such as imports (`ts_imports`) and re-exports (`ts__exports`); and write a set that many rows share
once, in a table of its own, and have each row name it by a number. A plain list copied into rows fails past some 512 bytes: keep it as JSON or YAML and read `data__values`.
A reduce has [its own limits](#reduces-rows-from-rows), 1,000,000 rows in among them.

- **Check the types first.** A run takes the types out and does not check them: run `tsc` before it, with
  [this `tsconfig.json`](../../vibe-agent-toolkit/README.md#check-its-types-first). It also finds a test that `ts` has not got.
- **A module imports** scripts and JSON of your repository, by relative path with the extension the file has (`./shared.ts`, not `./shared.js`), so maps and reduces can share a module of helper
  functions. From a package it imports types (`import type`), and `defineMap` and `defineReduce`; nothing else, so no `node:fs`. All of it must be git content of this repository, reached
  through no symbolic link, and no credential file. To share a module between repositories, copy it.
- **Its TypeScript** leaves only types to take out: no `enum`, no `namespace`, no `constructor(private name: string)`.
- **It answers from what it is given.** It is synchronous. There is no `Date`, `Intl`, `Promise`, `process`, `fetch`, timer, `Math.random`, `localeCompare` or `toLocaleString`, and no `import()` or `import.meta`. What it is
  given and the language's own objects are frozen, and its top level runs afresh for each file. `console` is there, and a run drops what it prints.
- **A map that calls itself.** Brackets are counted before it runs, a chain without them is not: `a.b.c...` or `a + b + c...`, some thousands long, takes a map that calls itself for each
  node out of its stack, and the file fails. A map that keeps its nodes in a list reads it. One thing is worse: on Node 22 a regular expression of the map's own that is first used when the stack is almost full can end the whole
  run without naming the file (Node 24 fails the file alone). So where the function that calls itself uses one, or reads fences, write the expression at the top of the module and, before you start, use it twice on text of the file's
  and read the fences. Made with `new RegExp`, or inside a function that has run only a few times, the engine may drop it again. Other maps need none of this. VAT prepares the expressions of the TypeScript
  and YAML parsers, but the engine may drop two of the YAML parser's while a map uses much memory.

With the store off, or in a tree git cannot key, a run holds 64 MiB of rows, as JSON: those of `data__*` and `ts__*` first, then the maps',
file by file and in each file map by map, each text once however many files have it. From the first file and map that pass the 64 MiB on,
that file and map and those after them have no rows. `<map>__routes` says `refused` with `PARSE_LIMIT_EXCEEDED` for each that
would have had some, and with its own code for one refused for another reason; each such file is a `MAP_FILE_NO_ROWS` error, and the check run fails. Have the maps give fewer rows, or route files away.

##### Searching text: `vat:text-search`

A map VAT ships, for a rule that asks where a pattern stands. You write no module:

```yaml
resources:
  maps:
    repo_text:
      module: vat:text-search
      include: ['**']
      exclude: [vibe-agent-toolkit.config.yaml, '**/*.zip']   # this file holds the patterns themselves
      parameters:
        patterns:
          option_name: { match: 'ownNotesOnly|own-notes', flags: i }
          home_path: { match: '/(Users|home)/[a-z]' }
  checks:
    no-home-paths:
      description: No file names a person's home folder.
      sql: SELECT path, line AS finding_line FROM repo_text__home_path
```

- Each pattern is the table `<map>__<pattern>`, with a row for every match: its `line` and `column`, from 1. The text that
  matched is stored nowhere, so a search is given credential files too. To read a value out of a text, write a map of `raw`, with
  `text.matchAll(/\.listen\((\d+)/g)`: each match has its groups, and an `index` for `positionAt`.
- The pattern runs over the whole file, not line by line, so `\s` and `[^x]` cross line breaks. The line is the one where the match starts, and two matches
  on a line are two rows.
- `match` is a JavaScript regular expression; `flags` are any of `i`, `m`, `s` and `u`. A binary file is examined and has
  no rows, unless the pattern sets `binary: true`.
- Put patterns over the same files in one map: a pattern more costs little, and maps with different patterns each run on each file and keep
  rows of their own. A pattern that matches very often can have a map of its own, because the limit on matches below is for each map.
- A file larger than 8 MiB, or with more than 16,384 matches in one map, is a `MAP_FILE_NO_ROWS` error: exclude it, narrow
  the pattern, or give that pattern a map of its own. So is one on which a pattern backtracks past the 30 seconds a file may take, and then no pattern of that map
  has rows for it; nothing of that is stored, so the next run tries again. The error names the map and not the pattern: split the map to
  find it. The search stops one match past the limit, so the count the error gives is not how many there are.
- A rule that expects a pattern to be found somewhere says so in its SQL (`WHERE NOT EXISTS (...)`): else it still passes
  once the name it looks for is gone.

##### Testing a check, a map or a reduce

`vibe-agent-toolkit/testing` has `runCheckOnFiles` for a check over files your test gives, `runMapOnText` for a map and `runReduceOnRows` for a reduce
([one example of all three](../../vibe-agent-toolkit/README.md#from-a-file-to-a-finding)). Each takes your config file, so a piece runs with its real module and
parameters. A project that writes a module or a test has `vibe-agent-toolkit` in its `devDependencies`. Prove both ways: files that break the rule fail, and files that keep it pass.

- **Assert `outcome` first, then `rows` and `findings`.** The outcome is `broken` when the check gave no answer or examined nothing it may not, `failed` when an error is left, else `passed`, warnings or not.
  A `broken` check mostly has no `rows`, just as one that found nothing. `rows` are what the SQL selected; `findings` are all else, such as a file no map could read. An error there means that `rows` may lack
  some, or hold a false one: a rule about what is missing misses that file's rows too.
- **A check that reads `ts_import_targets`** needs a `package.json` among its files whose script runs `tsc` over a `tsconfig.json` that includes the others. Without, the table has no rows, and
  the check can pass on a file it should report. `printed` warns of it.
- **A map, or a `data` or `ts` block of your config,** that the check reads and that gets none of the files breaks it, unless config says `allowEmpty`. Without such a block `printed` says so, as it does for an
  `include` glob of `data` that meets none of them. Other misspelt paths are not noticed, so state `examined`.
  A check reads the `data` block without naming `data__*` when it, its `examined` or a reduce below it names a `workspace_*` or `tsconfig_*` relation, `ts_import_targets`, `ts_program_files` or `ts_import_conditions`; the last three
  read the `ts` block too. So give such a test a file for each `include` glob of `data`, or expect the warnings in `printed`.
- `printed` holds what the modules print, and a warning when the SQL names a column nearly as VAT does (`line` for `finding_line`). What a map prints for a credential file is withheld, and what a reduce prints over rows of one.
  `runMapOnText` and `runReduceOnRows` have no path and withhold nothing: test with made-up tokens.
- Every file counts, one your `.gitignore` names too. A path is relative, with forward slashes. It needs git, and stores nothing. In one process the first call loads what the next ones use: 1.0 s, then 0.3 to 0.5 s, for a
  check with a map and a reduce (Node 24.24 on a busy laptop), so keep cases in one test file.

#### Reduces: rows from rows

A reduce is a module of your repository that turns rows into rows. To know only WHAT is reached, `WITH RECURSIVE` in the check is enough. Write a reduce when you need the path itself, or a result SQL
cannot build up. A rule that one map and SQL can say needs none. It is written with `defineReduce` from `vibe-agent-toolkit/authoring` and named in config:

```yaml
resources:
  reduces:
    package_reach:                       # named as a map is, and never as one of the maps
      module: ./tools/package-reach.ts   # relative to this file
      rows:                              # one statement for each list the module's `input.rows` declares
        links: SELECT root, path, targetPath FROM workspace_dependencies WHERE targetPath IS NOT NULL
      parameters: { from: packages/app/package.json }
  checks:
    app-reaches-no-lab:
      description: The app depends on no lab package, however far away
      sql: SELECT path, chain FROM package_reach__reached WHERE path GLOB 'packages/lab-*'
      examined: SELECT count(*) FROM package_reach__reached
```

- **Tables.** Each table is `<reduce>__<table>`, with `root` and `seq` (from 0 in each root) before the columns the module declares.
  A reduce has no `__routes`. A check, a query or another reduce names them; two reduces that read each other are refused.
- **Its statements** may name every relation a check may, a map's tables and another reduce's included. Each selects exactly the
  columns its list declares, and `root`; one that does not is refused, whether it gives a row or not. They take no `?`: write the value into
  the statement. To read a date call from outside its subquery, name it: `date(v) AS day`.
  A text that holds a NUL is an error.
- **Roots.** The module is run once for each root, over the rows of that root alone, and is not told which it is. `root` may be left out when the run has one
  root. A row whose `root` is null, or no root of the run, is an error.
- **Only functions with a fixed answer.** A statement that calls `random()`, `floor()`, `CURRENT_TIME`, `changes()` or the like is refused.
  `date()`, `datetime()`, `time()`, `julianday()`, `unixepoch()`, `strftime()` and `timediff()` work on the dates they are given. Written with
  `'now'`, `'localtime'` or `'utc'`, or with no date, they are refused too; given one of those out of a column, they fail on that row. A `LIMIT` that is no whole number
  counts as a value too, even written out (`LIMIT 'x'`). This holds for a reduce's statements only.
- **Row order.** The module gets each list sorted by its columns, so an `ORDER BY` at the end of a statement with no `LIMIT` changes nothing. What a statement takes from the order SQLite reads rows in is not refused,
  and can change with an edit of an unrelated file and with the projection store off: the rows a `LIMIT` keeps without an `ORDER BY`; `group_concat()`, `json_group_array()` and the like without an `ORDER BY` of their own;
  `row_number()`, `first_value()` and the like over a window without one; a column that is neither grouped nor aggregated beside an aggregate (`SELECT path, count(*)`);
  and a subquery in the place of one value that finds several rows, of which SQLite takes the first (`(SELECT path FROM resource_realizations)`).
  The safe habit: give each of them its own `ORDER BY`, inside the brackets for a function (`group_concat(path, ',' ORDER BY path, line)`, `row_number() OVER (ORDER BY path, line)`), over columns that tell every row apart,
  never `blob`, whose keys are others with the store off; give such a subquery an `ORDER BY` and `LIMIT 1`; and write `min(path)` for the lone column, or group by it.
- **No `rowid`.** A column a relation declares by the name `rowid` or `oid` is read as any other. Where SQLite keeps the row, which `rowid`, `_rowid_` and `oid` are for every other relation, is refused for the same reason:
  name the relation's own columns, or number the rows as above. VAT cannot see such a read where an alias or a relation around a subquery has the name, so
  do not give an alias the name `rowid`, `_rowid_` or `oid`, and in a subquery write the table before the name (`l.oid`). A check's or a query's own SQL may read it.
- **When it runs.** Once in a run, when a check or a query reaches it, after all it reads, and on every run: its rows are not
  stored. One that nothing reaches is not loaded. The maps it reads run over the same files and fail the run with the same
  `MAP_FILE_NO_ROWS`; one no check reaches, itself or through another reduce, is the [`MAP_UNUSED`](../../../docs/validation-codes.md#map_unused) warning.
- **One that fails breaks each check that reaches it,** through another reduce or not, and the others still run
  ([its codes](../../../docs/validation-codes.md#codes-of-a-reduce)). A check broken with no `reason.refusal` has a fault in
  its own SQL. Fix `MAP_FILE_NO_ROWS` first: a rule about what is missing may
  report falsely without that file's rows.
- **Its limits:** 1,000,000 rows in and 100,000 rows or 16 MiB out for each root, and 512 MiB of different texts in over all roots
  ([the record of them](../../../docs/architecture/fact-extractors-limits.md#the-reduce-caps)).
- **The module** is held to [the rules of a map's](#what-a-map-may-keep-and-use). Read what it prints in `printed`, from the testing functions. When a map below it was given a credential file, VAT withholds what the module's own error said and what it printed.
- **To follow imports,** do not resolve them yourself: copy the `steps` statement of [the README's rule](../../vibe-agent-toolkit/README.md#a-rule-that-follows-imports), which also gives a row for each import VAT
  could not follow. `ts_import_targets` alone has none for an import in a file no config compiles, or for `createRequire`, and with `target IS NOT NULL` it also hides those that did not resolve, so a rule over it can pass on them.
  One import can have two targets, one for each config. `ts_*` relations are by path and `ts__*` by a file's text, so
  use `ts_*`; only for what they lack, such as the names a file exports or imports, join `ts__routes` on `blob` and `variant` for the path.
- **To check a list of packages** you keep in config or in a file, compare it with `workspace_packages` and `workspace_dependencies` in SQL.

`data.reduces` in the report has an entry for each reduce that ran: its `state` (`ran`), `rowsIn`, `rowsOut` and `secs`, the time to load its
module, run its statements and run it. In a run that maps no file, the first one also starts the thread and loads TypeScript in it, so its `secs` are the largest.
Its module is loaded before the tree is read, but the time counts here: neither `populationSecs` nor `lensSecs` holds it, nor does the `durationSecs` of a check: add `populationSecs`, `lensSecs`, each reduce's
`secs` and each check's `durationSecs` to account for `durationMs`. Each load of a map's or a reduce's module is a unit of `--budget`, and so is each reduce. A run killed in either names it, and says why each one before it was refused.

#### Two rules to copy

##### An allowance list whose lines must still be needed

A list says who may do what, and a line nobody needs any more is a finding too. This needs no module: YAML is rows, and a pointer such as `/0/packages/1` leads to its entry's `/0/prefix`.

```yaml
# tools/allowed-imports.yaml
- prefix: packages/db/
  packages: [pg, sqlite3]
- prefix: packages/jobs/
  packages: [pg]
```

```yaml
# vibe-agent-toolkit.config.yaml
resources:
  extractors:
    data: { include: ['tools/allowed-imports.yaml'] }
  checks:
    driver-imports:
      description: A database driver is imported only where tools/allowed-imports.yaml says, and each line there is still needed
      with: |
        allowed AS MATERIALIZED (
          SELECT p.path AS list, p.line, p.value AS package, f.value AS prefix
          FROM data__values p JOIN data__values f ON f.root = p.root AND f.path = p.path AND f.variant = p.variant AND f.doc = p.doc
            AND f.pointer = substr(p.pointer, 1, instr(p.pointer, '/packages/')) || 'prefix'
          WHERE p.path = 'tools/allowed-imports.yaml' AND p.pointer GLOB '/[0-9]*/packages/[0-9]*'),
        used AS MATERIALIZED (SELECT path, line, package FROM ts_imports WHERE package IN ('pg', 'sqlite3'))
      sql: |
        SELECT path, line AS finding_line, package, 'not allowed here' AS problem FROM used u
        WHERE NOT EXISTS (SELECT 1 FROM allowed a WHERE a.package = u.package AND instr(u.path, a.prefix) = 1)
        UNION ALL
        SELECT list, line, package, 'no longer needed: ' || prefix FROM allowed a
        WHERE NOT EXISTS (SELECT 1 FROM used u WHERE u.package = a.package AND instr(u.path, a.prefix) = 1)
      examined: SELECT count(*) FROM allowed
```

A line no longer needed is reported at its own line in the list. `examined` counts the list's lines, so a misspelt key or an empty list fails the run instead of allowing or forbidding all.
A script that does not parse has no imports, so its line may be called unneeded: fix the `TS_FILE_NO_ROWS` beside it first.

##### A map that leaves the last step to a reduce

A map sees one file, so it cannot say what an imported name is. It can say what would settle it: here the pieces of a queue's name, in order, each a text, a constant of this file or one of another
module. The reduce settles each piece in turn, through as many files as it takes. A piece the map does not know stays open, and the check reports it instead of passing over it.

```ts
// tools/queue-names.map.ts
import { defineMap, type ts } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text', max: 200, nullable: true } as const;
interface Piece { text: string | null; name: string | null; specifier: string | null }
const OPEN: Piece = { text: null, name: null, specifier: null };

/** Each text the file gives a constant or `openQueue`, and what would settle it, piece by piece. */
export default defineMap({
  input: { kinds: ['ts'] },
  tables: {
    texts: { id: { type: 'integer' }, constant: text, line: { type: 'integer' } },
    pieces: { id: { type: 'integer' }, step: { type: 'integer' }, text, name: text, specifier: text },
  },
  map({ tree, ts, declarationsOf, positionAt }) {
    const isConstant = (node: ts.Node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const) !== 0 && node.parent.parent.parent === tree;
    /** A text as it is; a constant by its name, here or in the module it is imported from; else a piece that says nothing. */
    const piecesOf = (node: ts.Expression): Piece[] => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [{ ...OPEN, text: node.text }];
      if (ts.isTemplateExpression(node)) return [{ ...OPEN, text: node.head.text },
        ...node.templateSpans.flatMap(({ expression, literal }) => [...piecesOf(expression), { ...OPEN, text: literal.text }])];
      const made = ts.isIdentifier(node) ? declarationsOf(node)?.[0] : undefined;
      if (made !== undefined && isConstant(made)) return [{ ...OPEN, name: made.name.getText() }];
      if (made === undefined || !ts.isImportSpecifier(made)) return [OPEN];
      const { moduleSpecifier } = made.parent.parent.parent;
      return ts.isStringLiteral(moduleSpecifier) ? [{ ...OPEN, name: (made.propertyName ?? made.name).text, specifier: moduleSpecifier.text }] : [OPEN];
    };
    const texts: { id: number; constant: string | null; line: number }[] = [];
    const pieces: (Piece & { id: number; step: number })[] = [];
    const add = (at: ts.Node, constant: string | null, value: ts.Expression): void => {
      const id = texts.length;
      texts.push({ id, constant, line: positionAt(at.getStart()).line });
      pieces.push(...piecesOf(value).map((piece, step) => ({ id, step, ...piece })));
    };
    const visit = (node: ts.Node): void => {
      if (isConstant(node) && node.initializer !== undefined) add(node, node.name.getText(), node.initializer);
      if (ts.isCallExpression(node) && node.expression.getText() === 'openQueue' && node.arguments[0] !== undefined) add(node, null, node.arguments[0]);
      node.forEachChild(visit);
    };
    visit(tree);
    return { texts, pieces };
  },
});
```

```ts
// tools/queue-names.reduce.ts
import { defineReduce } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text' } as const;
const maybe = { type: 'text', nullable: true } as const;
const number = { type: 'integer' } as const;

/** Each queue that is opened, by its whole name, or null where a piece of it stays open. */
export default defineReduce({
  input: { rows: {
    texts: { path: text, id: number, constant: maybe, line: number },
    pieces: { path: text, id: number, step: number, text: maybe, name: maybe, target: maybe },
  } },
  tables: { opened: { path: { type: 'text', max: 1024 }, line: number, queue: { type: 'text', max: 1024, nullable: true } } },
  reduce({ rows }) {
    const piecesOf = Map.groupBy(rows.pieces, ({ path, id }) => `${path}#${id}`); // in the order of `step`: rows arrive sorted
    const constants = new Map(rows.texts.filter(({ constant }) => constant !== null).map(({ path, constant, id }) => [`${path}#${constant}`, `${path}#${id}`]));
    const settled = new Map<string, string | null>();
    const settle = (key: string | undefined): string | null => {
      if (key === undefined) return null;
      const known = settled.get(key);
      if (known !== undefined) return known;
      settled.set(key, null); // so two constants that name each other stay open
      const parts = (piecesOf.get(key) ?? []).map((piece) => piece.text ?? (piece.target === null ? null : settle(constants.get(`${piece.target}#${piece.name}`))));
      const whole = parts.includes(null) ? null : parts.join('');
      settled.set(key, whole);
      return whole;
    };
    return { opened: rows.texts.filter(({ constant }) => constant === null).map(({ path, id, line }) => ({ path, line, queue: settle(`${path}#${id}`) })) };
  },
});
```

```yaml
# vibe-agent-toolkit.config.yaml
resources:
  extractors:
    data: { include: ['queues.json'] }
  maps:
    queue_names: { module: ./tools/queue-names.map.ts, include: ['src/**'] }
  reduces:
    queue_opens:
      module: ./tools/queue-names.reduce.ts
      rows:
        texts: SELECT root, path, id, constant, line FROM queue_names__texts
        pieces: |
          SELECT DISTINCT p.root, p.path, p.id, p.step, p.text, p.name, CASE WHEN p.specifier IS NULL THEN p.path ELSE t.target END AS target
          FROM queue_names__pieces p LEFT JOIN ts_import_targets t ON t.root = p.root AND t.path = p.path AND t.specifier = p.specifier
  checks:
    queues-are-listed:
      description: Every queue the code opens is in queues.json
      sql: |
        SELECT path, line AS finding_line, coalesce(queue, 'a name VAT cannot follow') AS queue FROM queue_opens__opened
        WHERE queue IS NULL OR queue NOT IN (SELECT value FROM data__values WHERE path = 'queues.json' AND type = 'string')
      examined: SELECT count(*) FROM queue_opens__opened
```

With `export const PREFIX = 'eu-'` in one file, `` openQueue(`${PREFIX}bills`) `` in another is reported as `eu-bills` when `queues.json` has no such text. A parameter, a `let` and two constants that name each other are reported as names that cannot be followed.

**Which files become TypeScript rows** (`resources.extractors.ts`). The extension decides, as the
variant table under **TypeScript relations** (`vat resources query`, above) gives; the block can
only route files away:

```yaml
resources:
  extractors:
    ts:
      exclude: ['**/test/fixtures/invalid/**'] # never read
```

Patterns are case-sensitive and anchored at the project root; `**/node_modules/**` is never read, and only git content
is routed. The block is strict. A declared block that routes no file in the tree refuses a
statement naming a `ts__*` relation or `ts_imports` (`CONFIG_INVALID`), unless it sets
`allowEmpty: true` (only `true` is accepted).

**Which commands are the TypeScript compiler** (`resources.typescript.compilers`), for
`tsconfig_invocations`. The default is `tsc`, `tsc-native` and `ngc`; a list replaces it:

```yaml
resources:
  typescript:
    compilers: ['tsc', 'tsc-native', 'ngc', 'vue-tsc']
```

The list only names which commands are read as compiling. The parse runs TypeScript's config
parser without `extraFileExtensions`, as plain `tsc` does, so a `vue-tsc` project's `.vue` files are
never `tsconfig_files` members. An entry is a basename: one holding a `/` never matches, and an
empty list reads no invocation at all.

## Integration with vibe-validate

The exit code is the gate — 1 exactly when an error-severity finding (or the
nothing-validated refusal) is in the document — so a vibe-validate step needs
nothing more than the command:

```yaml
# vibe-validate.config.yaml
validators:
  markdown:
    run: vat resources validate docs/
```

`--format text` prints one `location:line: severity: message [code]` line per
finding on stdout, for an extractor that reads compiler-style lines.

## More Information

- GitHub: https://github.com/jdutton/vibe-agent-toolkit
- Issues: https://github.com/jdutton/vibe-agent-toolkit/issues

## Example reports

Each block below is a real document from the built CLI, trimmed where noted; `packages/cli/test/integration/tagged-report-examples.integration.test.ts` validates every `vat-report=<verb>` block against that verb's registered schema.

### `resources scan`

A scan of a project that declares no collections. Produced by `vat resources scan .`.

```yaml vat-report=resources scan
status: ok
examined: 2
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 184
data:
  root: /work/project
  extentSource: git
  collections: {}
```

### `resources validate`

The same project validated. Produced by `vat resources validate`.

```yaml vat-report=resources validate
status: ok
examined: 2
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 82
data:
  root: /work/project
  population: derived
  collections: {}
```

### `resources query`

One read-only SQL statement; the answer is under `data.rows`. Produced by `vat resources query "SELECT count(*) AS n FROM resources"`.

```yaml vat-report=resources query
status: ok
examined: 16
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 225
data:
  root: /work/project
  columns:
    - n
  rows:
    - n: 16
  population: derived
  populationSecs: 0.221
  lensSecs: 0
  lensesEvaluated: []
  lensPopulation: none
```

### `resources check`

The built-in checks, cut to the first. Produced by `vat resources check`.

```yaml vat-report=resources check
status: ok
examined: 16
findings: []
summary:
  errors: 0
  warnings: 0
  info: 0
gate:
  strict: false
durationMs: 86
data:
  root: /work/project
  population: store
  populationSecs: 0.0819
  lensSecs: 0
  lensesEvaluated: []
  lensPopulation: none
  checksRun: 3
  checks:
    - name: claude-rule-glob-inert
      durationSecs: 0.0000399
      rows: 0
      builtin: true
```
