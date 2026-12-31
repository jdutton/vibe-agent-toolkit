---
name: vat-knowledge-resources
description: Use when working with VAT resource collections, per-directory frontmatter schema validation, link validation, or the vat resources commands. Covers collection configuration, schema mapping, validation modes, querying the resource projection with SQL via `vat resources query`, and the tables, config keys and error codes of `vat resources check`, `resources.maps` and `resources.reduces`.
---

# VAT Resources: Collections & Frontmatter Validation

## What Resource Collections Are

A **resource collection** is a named group of files that share a validation schema.
Collections are defined in `vibe-agent-toolkit.config.yaml` and enable different
directories to have different required frontmatter — without writing a single line of code.

## Config Format

```yaml
resources:
  collections:
    # Name your collection to match the doc type
    systems:
      include: ["docs/systems/**/*.md"]
      exclude: ["docs/systems/README.md"]   # exclude human-only ToCs
      validation:
        frontmatterSchema: "schemas/system.schema.json"
        mode: permissive    # required fields enforced; extra fields allowed

    adrs:
      include: ["docs/architecture/adr/**/*.md"]
      validation:
        frontmatterSchema: "schemas/adr.schema.json"
        mode: permissive

    skills:
      include: ["**/SKILL.md"]
      validation:
        frontmatterSchema: "@vibe-agent-toolkit/agent-skills/schemas/skill-frontmatter.json"
        mode: strict         # SKILL.md: no extra fields beyond spec
```

## Validation Modes

| Mode | Required fields | Extra fields | Use for |
|---|---|---|---|
| `permissive` | Enforced | Allowed | Docs with project-specific extras |
| `strict` | Enforced | Error | SKILL.md, API specs, tightly controlled schemas |

**`strict` only rejects extras when the JSON Schema sets `"additionalProperties": false`.** `mode: strict` makes VAT *honor* that schema constraint; without it (or with `additionalProperties: true`), extra fields are still allowed even in strict mode. So a tight schema is two parts: `mode: strict` in the collection config **and** `"additionalProperties": false` in the schema file. `permissive` gives every object schema at the root and under `properties`, `allOf`, `anyOf`, `oneOf` and `items` (in every `$ref`-ed file) `additionalProperties: true`; a schema-valued `additionalProperties` is kept as a constraint, and `$defs`, `not` and `if` are left as written. When `mode` is omitted, collection validation defaults to `permissive`.

## Running Validation

```bash
# Validate all collections (reads vibe-agent-toolkit.config.yaml)
vat resources validate

# Validate specific collection only
vat resources validate --collection systems

# Validate with extra schema (adds to collection schemas)
vat resources validate --frontmatter-schema ./extra.json
```

## Asking the Projection a Question Directly

`vat resources validate` answers the questions it was written for. When you need one it has no
field for — which files carry which headings, what links at what, which paths the parser refused
and why — `vat resources query` runs ONE read-only SQL statement against the same population:

```bash
vat resources query "SELECT path FROM resource_realizations WHERE ext = '.md' LIMIT 5"
vat resources query 'SELECT * FROM blob_conditions'        # what was refused, and why
vat resources query 'SELECT rawRef FROM blob_references WHERE syntacticForm = ?' --param markdown-link
```

The answer is the shared report envelope: the rows are `data.rows` (`data.columns` names them, even
for an empty answer), and `examined` is the population the statement ran over — so zero rows over a
populated tree is `status: ok`, exit 0. A refused statement is `status: error`, `USAGE_INVALID`, exit 2.

A statement naming a table or column that does not exist gets the real columns of the tables it
named — VAT ships no schema version, so that listing is how you find what a name became. The
statement is also **compiled before the projection is populated**, so a typo costs milliseconds
instead of a full crawl (measured on an adopter: 8.3 s → 0.5 s). Writes are refused (read off the
compiled statement, and by `PRAGMA query_only`), `ATTACH` is refused, and a statement carrying a
second statement is refused outright, because SQLite compiles only the first and **discards the
rest without error**. A run holds only the tables its statements name as an identifier, and a
statement reads only a table it names itself (`FROM 'blobs'`, single-quoted, names none and is
refused), so asking which tables exist is refused too: `sqlite_schema`, `pragma_*`, `dbstat`,
`changes()`; placeholders are `?` only. Without `ORDER BY`, rows come in the same order warm or cold: primary-key order for a plain
scan of one table; a join, `GROUP BY` or `DISTINCT` follows the plan.

### 🚨 The corpus is the TRACKED TREE, not your configured resource set

`resources.include` and `resources.exclude` scope `vat resources scan` and `vat resources validate`.
They do **not** scope the projection, so they do not scope `query` or `check`. The projection holds
every file git tracks plus untracked-but-not-ignored work; `.gitignore` IS honoured, so nothing
under `node_modules` reaches it.

Measured on one adopter: `scan` reported **1,473** files while the projection held **11,685**
members — including 142 rows under a path the config excluded. That gap produced a genuine false
finding before anyone noticed it.

That is what a projection IS — the tree, not a view of it — and it is what lets a query ask about
files no collection claims. But it means **a `WHERE` clause is the only thing narrowing your
statement**, in a `query` and in a `check` alike:

```sql
SELECT path FROM resource_realizations
 WHERE path NOT LIKE 'docs/architecture/adrs/archive/%'
```

⚠️ **A symbolic link is never realized** — no row sits at a link's own path, so a
`link/CLAUDE.md` Claude Code reads through the link counts in no size, chain or rules-pattern
query. It is not silently absent: each link is a `realization_conditions` row —
`EXTENT_SYMLINK_NOT_REALIZED` when the target is in-root, naming it and whether it is realized, or
`EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT` when the target resolves outside the root (never named), or
`EXTENT_SYMLINK_TARGET_UNRESOLVED` when it resolves to nothing, or `EXTENT_SYMLINK_TARGET_UNREADABLE`
when the OS refused or failed the lookup (the class is in `targetFaultClass`). Ask for all four codes
or links are missing from the answer:
`SELECT path, message FROM realization_conditions
  WHERE code IN ('EXTENT_SYMLINK_NOT_REALIZED', 'EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT', 'EXTENT_SYMLINK_TARGET_UNRESOLVED', 'EXTENT_SYMLINK_TARGET_UNREADABLE')`
lists them.

**Read `population` in the output before you trust a timing.** It is `derived` or `store` — whether
the rows were built by this run or read from the projection store — and it is reported rather than
inferred, because a correct store hit and a correct re-derivation produce identical rows.
`populationSecs` sits beside it and says what that origin was WORTH, so the tell is not a bare label
you have to take on faith. `vat resources check --help` carries the current reference timings
(VAT's own repo and a ~10k-file adopter tree, warm and cold) — read them there rather than from a
number pasted here. `lensPopulation` (`none`, `store`, `derived`) is the same tell for the lens
relations the statement named, and `vat resources validate` publishes `data.population` too, always
`store` or `derived`. `VAT_PROJECTION_STORE=0` skips only the store, so the run reports `derived`.

⛔ There is **no `engine` field**. An earlier RC published one (`sqlite | ephemeral`) to say which
database answered the SQL; it is gone, because the answer is now always the same. The statement
always runs against an in-memory database holding this tree's projection and nothing else — a
selected store makes the POPULATION cheap and is never itself queried. If you are reading a doc or
a script that branches on `engine`, it predates this and is wrong.

⚠️ Values come back exactly as SQLite holds them — a boolean as `0`/`1`, a date and a JSON column
as text. They are **not** decoded, because decoding needs a table spec and arbitrary SQL has none.

**The projection store is ON by default.** VAT writes a SQLite cache of each scanned tree under
`<tmpdir>/.vat-cache/` (measure yours with `du` after a warm run), bounded at three trees per
repository, eight repositories and three separate budgets: 190 MB of stored row bytes
for the most recent content keys whose facts fit (about 130 MB on disk), 500 MB of stored row bytes for the most recent
`data__*`, `ts__*` and map row sets that fit (350 to 410 MB on disk as measured, which is not a bound, on top), and 256 MB of logical row
bytes for the most recent stored tsconfig and import-resolution answers (size on disk not measured). A run that passes any of these budgets by itself says so on stderr. `vat cache clear`
reclaims it.
`VAT_PROJECTION_STORE=off` opts out of the store alone; `VAT_CACHE=0` vetoes every VAT cache. The store makes the POPULATION
cheap and is never itself queried.

### `claude_rule_patterns` — what each `.claude/rules` glob scopes

One row per `paths:` glob of one rules file: `pattern`, `literalPrefix` (its glob-free leading
segments), `witnessPath` (the first file it matched, or null) and `status`. ⚠️ `literalPrefix` is
NOT a match bound: Claude Code matches with gitignore rules after stripping a trailing `/**`, so a
pattern with no `/` before its last character (`src/**`, `src/`) matches at any depth
(`packages/cli/src/x.ts`). Use it for prefix containment only when the stripped pattern still has a
`/` before its last character.

⚠️ **Four statuses, and the last two are traps.** `matched` and `inert` are the plain cases.
`unevaluated` means VAT never ran the matcher for that ONE pattern, because it is the entry that
exhausted Claude Code's 1,000-pattern / 4 MiB budget, which is spent per pattern as the list is
walked — so a live glob beside a refused one is evaluated and reported normally. A brace-free
pattern costs nothing, and there is no `{1..n}` range expansion. `gitignored` means the glob
matched nothing VAT can see and covers gitignored territory (`dist/**`). VAT never reads those files, but Claude
Code does, so the rule may still load. **Filter `status = 'inert'`, never
`status != 'matched'`** — the latter reports a VAT blind spot as the author's dead glob, and
deleting that glob could break a rule that still loads.

🪤 **"Which rule FILES fire on nothing?" is not an anti-join.** The intuitive query — rules files
with no row in `claude_context_loads` — is `status != 'matched'` wearing a `LEFT JOIN`: that table
holds one row per glob that CAN fire, so a pattern refused by the expansion budget has no row there
either, and a rule whose globs were all refused reads as dead while firing perfectly well. Ask the
pattern table instead: a file is dead only when every one of its globs is `inert`. Take the size
from `blobs` — `resource_realizations` carries no size column, and `claude_context_loads` carries
`bytes` but cannot see the file you are looking for:

```sql
SELECT r.path, b.bytes, COUNT(DISTINCT p.ordinal) AS globs
  FROM claude_rule_patterns p
  JOIN resource_realizations r ON r.resourceId = p.resourceId
  JOIN blobs b ON b.contentKey = r.contentKey
 GROUP BY r.path, b.bytes
HAVING SUM(p.status != 'inert') = 0
```

One statement answers both halves of a rules-hygiene gate — which rule files are dead, and how big
each rule file is — and it names no lens relation, so it costs nothing beyond the population.

### `harness_blob_facts` / `harness_blob_imports` — what a file `@`-imports, as the harness reads it

Facts exist only for blobs the harness reaches (its entry points and their imports, its
declared-dialect extents), never for every blob VAT parses — join `harness = 'claude-code'` and read
an absent row as "not reached", never as zero:

```sql
SELECT b.contentKey, f.injectedBytes, f.injectedTokens, f.paths
  FROM blobs b
  JOIN harness_blob_facts f ON f.blob = b.contentKey AND f.harness = 'claude-code'
```

`harness_blob_imports` is one row per `@` import the harness's own extractor reads out of a blob,
keyed `(blob, harness, ordinal)`: `rawRef` as authored, `target` (what it resolves — `@` dropped,
`#fragment` cut, `\ ` read as a space) and `line`.
🪤 **Never answer "what does this CLAUDE.md import" from `blob_references`.** Its `at-prefixed`
rows are VAT's candidates, not the harness's imports: `(@a.md)` is a candidate and loads nothing,
`@a.md.` imports a file named `a.md.`, and a `@` in a `.ts` import's code span is code. The size
Claude Code CHARGES for a memory file is `harness_blob_facts.injectedTokens` (frontmatter and HTML
comment blocks removed, trimmed), not `blobs.tokenEstimate`; `injectedBytes = 0` means the file is
dropped and its imports never followed. Which files it scopes by `paths:` is
`harness_blob_facts.paths` (null = unscoped), read the harness's way for any extension — never
`blobs.frontmatter`.

### `skill_text_facts` / `skill_text_matches`: what the skill validators matched in a markdown file

Every markdown blob has exactly one `skill_text_facts` row (`lineCount`, the raw first-H1 text `h1`,
`frontmatterFence` (`none`, `unclosed` or `closed`: whether the file opens a `---` frontmatter block
and closes it), `matchCount`, `held`); no other blob has one. `skill_text_matches` holds one row per match, keyed
`(blob, ordinal)`: `family` (the detector), `patternId`, `line`, the raw `matchText` and
`loneSurrogates` (null unless the match held a lone surrogate). A record past 16,384 matches or 4 MiB
is not held: `held` is false and it has no match rows, so count matches with `matchCount`, not by
counting rows. A family ending in `Body` numbers `line` within the body below the frontmatter, not
from the top of the file:

```sql
SELECT r.path, m.family, m.patternId, m.line
  FROM skill_text_matches m
  JOIN resource_realizations r ON r.contentKey = m.blob
 WHERE m.family = 'nonPortableCommand'
```

### `data__*`: JSON, JSONC, JSON Lines and YAML files and `.npmrc` as rows

Every `**/package.json` (strict `json`), every `**/tsconfig*.json` and `**/jsconfig*.json`
(`jsonc`: comments and trailing commas allowed), every `**/pnpm-workspace.yaml` (`yaml`: YAML
1.2, core schema) and every `**/.npmrc` (`ini`) is read as rows, only when a statement names a
`data__*` relation; `**/node_modules/**` never is. Route more files, or fewer, under
`resources.extractors.data`:

```yaml
resources:
  extractors:
    data:
      include: ['tools/waivers.json', '.github/workflows/*.yml'] # by extension: .json, .jsonc, .yaml/.yml, .jsonl/.ndjson
      jsonc: ['**/turbo.json', '.vscode/*.json']  # JSONC whatever the extension
      exclude: ['**/test/fixtures/**']           # never read, defaults included
      # allowEmpty: true                         # excuses a block that routes nothing AND an include glob that matches nothing
```

One variant per path: `exclude`, then `.npmrc` as `ini`, then `jsonc`, then the defaults, then
`include`, then a collection's `dataSchema` claim (by extension, as `include`). Ask
`data__values` (`root`, `path`, `variant`, `pointer`, `key`, `depth`, `type`, `value`, `lexeme`,
`line`) first: it is every node of every routed file, minus nodes a repeated key shadowed (the last
occurrence wins).

```sql
SELECT path, value FROM data__values WHERE pointer = '/engines/node'
```

The stored tables are keyed by content (`blob`) and `variant`: `data__files` (one row per file),
`data__documents`, `data__nodes` (every node in pre-order, `pointer` RFC 6901, `depth` 1 at the
root, `shadowed`, and for YAML `tag` and `aliasOf`) and `data__conditions` (`DATA_DUPLICATE_KEY`,
`DATA_LOSSY_NUMBER`, `DATA_NON_STRING_KEY`, `DATA_YAML_DUPLICATE_KEY`). Join them to a
path through `data__routes` (`root`, `path`, `blob`, `variant`, `state`, `code`). `value` keeps the
source type: `1` is an integer, `1.0` a real, `true` the integer 1, so read `type` to tell a
boolean from a number.

**YAML reads as YAML 1.2, nothing more.** Every document of a stream is rows (`doc` 0..n-1; an
empty stream has `documents` 0 and no nodes). Aliases are expanded, each copied row carrying
`aliasOf` (the ordinal it copies), and the copies count against the `outputRows` cap. `<<` is a
plain key, never merged. `yes` and `on` are strings, and a `%YAML` directive other than 1.2 is
`DATA_YAML_VERSION`. A non-string key (`1:`, `true:`) is keyed by its source text and raises
`DATA_NON_STRING_KEY`. `lexeme` keeps a number as written, but only a plain integer lexeme is
stored INTEGER: `0x1F` and `+1` are REAL, so filter on `type = 'number'`; `.inf` and `.nan` are
`DATA_LOSSY_NUMBER`.

**`.npmrc` stores only allowlisted keys, never secrets.** Only `link-workspace-packages` (the
reviewed list `NPMRC_ALLOWED_KEYS`) becomes rows; every other key (`_authToken`, `//<registry>/:...`)
and everything from the first `[section]` on is dropped before a row or message is built. `${VAR}`
is stored literally, never expanded. No glob reaches the allowlist another way: `.npmrc` is always
`ini`, `include` never routes a file as `ini`, and only `exclude` keeps one out.

**A routed file with no rows fails the run, and blinds nothing else.** Every `data__*` relation
answers from the files that have rows, and each file without is one `DATA_FILE_NO_ROWS` error at
its path (exit 1), naming its state and code: `defective` (malformed, a comment in a strict `json`
file, not text, a lone surrogate, a `%YAML` version other than 1.2, past a size or depth cap, or a
read the filesystem refused or failed: fix it, route it as `jsonc`, or `exclude` it), or `refused`
when this run could not decide (time or memory cap, changed or gone mid-run, out of file
descriptors or busy: run again). `SELECT path, state, code FROM data__routes WHERE state <> 'facts'`
lists them.

**So a check takes its subjects from `data__routes WHERE state = 'facts'`.** A file with no rows
has no values, so a check that takes every route as a subject reads it as "declares nothing" and
adds a false finding to the file's `DATA_FILE_NO_ROWS`. Skip a `workspace_packages` member whose
`package.json` route is not `facts` for the same reason. Only an existence question ("is this file
routed at all?") reads every route, because a broken file still exists.

### `workspace_*`: workspace members and which member each dependency names

Computed per run from the data rows, never stored, only when a statement names one:
`workspace_packages` (`root`, `path`, `dir`, `name`, `version`, `private`, `workspaceRoot`),
`workspace_dependencies` (`root`, `path`, `field`, `name`, `range`, `targetPath`, `protocol`:
`workspace`, `catalog`, `npm`, `link` or `file`) and `workspace_conditions` (`root`, `path`, `code`,
`seq`, `message`). The root `package.json`'s `packageManager` picks `pnpm-workspace.yaml`
(`packages`) or `package.json#workspaces` (npm, yarn, bun). With no `packageManager`, the manager
is read from which lockfile exists, by path only (`WORKSPACE_MANAGER_INFERRED`), or is
`WORKSPACE_MANAGER_UNKNOWN`. `targetPath` is the member's `package.json` a dependency **names**,
never what an install links (that depends on registries, version checks, user-global settings and
catalogs, none in the repository): a `workspace:` path, `file:`, `link:` or a bare path (`../b`,
labelled `file`, or under pnpm `link` for a directory) by directory (null and
`WORKSPACE_PATH_UNRESOLVED` when it holds no member, or for bun's `link:<package name>`), anything
else by the dependency's name (`npm:<name>@` and pnpm's and bun's `workspace:<name>@` name
`<name>`), with no version check. npm names a member with no `name` by its folder; under any other
manager it is `WORKSPACE_MEMBER_NAMELESS`. A `package.json` routed as `jsonc` is
`WORKSPACE_READ_AS_JSONC`. `range` is as written; judge policy over `protocol` in SQL.

```sql
-- a dependency that names a member but is not written workspace:
SELECT path, name, range FROM workspace_dependencies WHERE targetPath IS NOT NULL AND protocol <> 'workspace'
```

A member `package.json` with no rows keeps its row with null `name`, `version` and `private` and a
`WORKSPACE_MEMBER_NO_ROWS` condition (`WORKSPACE_MEMBER_EXCLUDED` when it is routed away), and its
root one `WORKSPACE_TARGET_UNKNOWN` at the root `package.json`: every name match in that root is
uncertain. Two members with one name are each
`WORKSPACE_DUPLICATE_NAME`, and a dependency on that name has `targetPath` null; a malformed member
list is `WORKSPACE_PACKAGES_MALFORMED`. A
`workspace:` dependency under a root that declares no workspace is a condition at its manifest
(`WORKSPACE_ROOT_OUTSIDE_ROOT`, or `WORKSPACE_NOT_DECLARED` under pnpm); excluding a fixture ends
it. A root that cannot be answered (a `package.json` or `pnpm-workspace.yaml` with no rows or
routed away, a repeated `packages` key or a `<<` that may supply it in `pnpm-workspace.yaml`) has no rows and one
`WORKSPACE_ROOT_REFUSED` condition while another root answers; only when no root answers are the
three relations **refused** (`RUN_INCOMPLETE` when a rerun may answer: a time cap, a file changed under the run, a dead parse
worker, a busy file or no free descriptors; `INPUT_UNREADABLE` otherwise, the step's code leading the message). A root below its repository's
top level that declares no workspace is `WORKSPACE_ROOT_MAY_BE_ABOVE`. A check over membership should read `workspace_conditions` for these
gap codes. The `data__*` relations still answer.

**A file no route covers has no rows, and zero rows is a check's pass.** Give a check about one file
an `examined:` count over `data__routes` (`SELECT COUNT(*) FROM data__routes WHERE path = '...' AND
state = 'facts'`), so a file that is not routed fails it as `RESOURCE_CHECK_EXAMINED_NOTHING`. An
`include` glob that matches nothing is a `DATA_INCLUDE_GLOB_INERT` warning, not a refusal, unless
the block routes nothing at all. A file of a named credentials kind (`.netrc`, `.env*`,
`.git-credentials` and the like, a closed list matched by file and folder name) is never routed, whatever glob
matches it, and is a `DATA_CREDENTIAL_FILE_NOT_ROUTED` warning; an `.npmrc` routes as `ini` and a
`.yarnrc.yml` as `yarnrc`, each through a key allowlist (keys outside it answer zero rows). Don't parse a digest out of `blob`: a tracked file's key is its git
object ID. To compare a value with a recorded digest, `sha256(x)` hashes TEXT or a BLOB in SQL (a
number answers NULL: hash `CAST(x AS TEXT)`); `text REGEXP pattern` (or `regexp(pattern, text,
flags)`) matches a JavaScript RegExp. A CTE read from a correlated subquery can be inlined and
re-run for every outer row: write `WITH x AS MATERIALIZED (...)`.

### `git_content` and `tsconfig_*`: git's own content, and the TypeScript configs scripts compile

Computed per run, never stored, only when a statement names one. `git_content` (`root`,
`repository`, `path`) lists tracked files present in the worktree plus untracked files no ignore
rule covers. The `tsconfig_*` relations are `tsconfig_invocations`, `tsconfig_references`,
`tsconfig_closure`, `tsconfig_configs`, `tsconfig_extends`, `tsconfig_files`, `tsconfig_paths` and
`tsconfig_conditions`: which configs the `package.json` scripts compile (compilers from
`resources.typescript.compilers`, default `tsc`, `tsc-native`, `ngc`), plus the configs no script
compiles that `resources.typescript.configs` lists (paths relative to the config file written with
`/`, `./...`, `../...` or a file name, each read as a `tsc -p` argument; an absolute path, a package
name or a backslash is `CONFIG_INVALID`), and what TypeScript's own
config parser makes of them, over `git_content` only, so a gitignored or generated file is never a
member. Under `node_modules` only a declared workspace member exists, linked as an isolated (pnpm)
install links it and answered by its git-content path. One refusal refuses all eight (`TSCONFIG_*`);
`git_content` still answers.

The resolved import graph, `ts_import_targets`, `ts_program_files` and `ts_import_conditions`, is
what TypeScript resolves each collected reference to under each demanded config (`targetKind`
`file`, `member`, `memberUndeclared`, `external`, `builtin`, `lib`, `outputUnmapped`,
`unresolved`), which files each config's program holds, and two conditions
(`TS_OUTPUT_REDIRECT_AMBIGUOUS`, `TS_VERSION_SKEW`). It is the compiler's view, not a runtime's.
It joins `ts_imports` on `(root, path, ordinal)`, and the `tsconfig_*` refusal refuses it too.

### `ts__*` and `ts_imports`: TypeScript and JavaScript module syntax as rows

Read only when a statement names one. Every git-content `.ts`, `.mts`, `.cts`, `.tsx`, `.js`,
`.jsx`, `.mjs` and `.cjs` file outside `**/node_modules/**` and not on the credentials list (`.env.js`; `check` names each: `TS_CREDENTIAL_FILE_NOT_ROUTED`) is routed by extension (case-sensitive;
declaration files as `dts`), and parsed by the TypeScript VAT ships, never a program and never the
project's own. Route files away with `resources.extractors.ts.exclude`; there is no `include`.
Stored, keyed by `blob` and `variant`: `ts__files` (`moduleSyntax`, `hasJsx`,
`globalAugmentation`), `ts__imports` (one row per module reference: `ordinal`, `kind`, `specifier`,
`scope`, `typeOnly`, `line`, `column`, `nodeLine`, `nodeColumn`, ...), `ts__import_names` (one row
per local binding of a static import or a `require`, none for `await import()`: `import`, `imported`, `local`) and `ts__exports` (top-level statements only:
`name`, `kind`, `local`, `space`, ...). `space` is `type`, `value`, `both`, or null when the file's
syntax does not say (`export { x }`, a re-export, `export default x`): follow a null row, never read
it as `value`. Computed per
run: `ts__routes` (`root`, `path`, `blob`, `variant`, `state`, `code`) and **`ts_imports`, the one a
check reads**: every `ts__imports` column per routed path, plus `package` (a bare specifier's package
name), `builtin` (by the running Node) and `lexicalTarget` (a relative specifier folded against the
file's directory, relative to the root):

```sql
SELECT path, line, specifier FROM ts_imports WHERE package = 'lodash' AND NOT typeOnly
```

`kind` is a closed list (`import`, `export`, `importEquals`, `dynamic`, `importType`, `require`,
`createRequire`, `ambient`, the three `/// <reference>` forms, and in `.js` files two JSDoc forms),
matched by spelling: any other way of loading a module is no row, nor is one that only asks where it is (`require.resolve`). Any TypeScript parse diagnostic
makes the file `TS_PARSE_ERROR` with no rows (JSX in a `.ts` file is one), one `TS_FILE_NO_ROWS`
error at its path that fails the run while every other file answers, as for `data__*`. So take a
check's subjects from `ts__routes WHERE state = 'facts'`, or from `ts_imports`, which holds only
those.

Do not resolve imports yourself: `ts_import_targets` has the file each one leads to, `paths` and workspace packages included. There is an example of a rule that [follows them](#a-rule-that-follows-imports).

### Relations that are COMPUTED, not stored — and are skipped unless you name them

Beside the materialised tables, `query` and `check` expose relations a lens computes for the run:
`lens_contexts`, `edges` and `edge_resolutions` (the resolved link graph), and
`claude_context_chains` / `claude_context_loads` (what loads into an agent's context at each working
location, each load carrying a `launchCharge` — the rows `vat claude context` reports over).

**A lens runs only when a statement you declared names one of its relations**, so a statement naming
none pays nothing for them. A statement reaching for a relation nothing evaluated is **refused**,
never answered from the empty table — an empty table and a healthy tree are the same answer.

`changed_files` (`path`, `status`, `oldPath`, `similarity`) is what THIS CHANGE touched under the
root: pass `--base <ref>` to `vat resources query`, `vat resources check` or `vat validate`. It
compares the working tree (staged or not) plus untracked, non-ignored files with the **merge base**
of `<ref>` and `HEAD` — GitHub's "files changed", so a branch behind `main` never lists what `main`
moved since. `status` is `added`, `modified`, `deleted`, `renamed` or `type-changed`; `oldPath` /
`similarity` are set for a rename — a move is `renamed` whether or not you `git add`-ed it, a copy
is `added`, and `git rm --cached` on an unchanged file is no row. A rename across the project root's
boundary is seen from inside it (in = `added`, out = `deleted`); a nested repository or submodule is
one row naming its directory. A conflicted file mid-merge is listed as it stands on disk, markers
and all. A file marked assume-unchanged, or skip-worktree and present on disk, is read as it
stands, and an untracked file outside a sparse checkout's definition is listed. Two flagged states
refuse: a skip-worktree file deleted from disk outside a sparse checkout, and a skip-worktree file
on disk inside a directory a sparse index holds collapsed while
`sparse.expectFilesOutsideOfPatterns` is true (git would hide the change). A statement reading it is **refused** naming the fix, with a code naming the fault:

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

A CTE named `changed_files` is refused as `USAGE_INVALID` too; so is a bare alias `changed_files`
with no `AS` run without `--base` (a known over-match: spell the alias with `AS`). The exit code does not tell these apart — the code does:
`vat resources query` publishes it as `error.code`; for a check it is `RESOURCE_CHECK_BROKEN` on
that check only, carrying `reason: { refusal: <code> }`. `--base` is read only when a statement
names `changed_files`. Scope a check to what a change touched:

```sql
SELECT c.path FROM changed_files c
 WHERE c.path LIKE 'docs/specs/%' AND c.status != 'deleted'
```

🪤 `claude_context_chains` holds ONE ROW PER WORKING LOCATION, so the obvious
`JOIN claude_context_chains ON chainId` multiplies every load row by the locations sharing that
chain. Select from `claude_context_loads` alone and reach the chain relation by correlated subquery.

🚨 **A launch-cost sum MUST filter `launchCharge = 'charged'`.** VAT ships no context budget: what a
launch chain may cost is your call, written as your own check over these rows. `claude_context_loads`
also holds every path-scoped rule and every file that is not paid at launch; on one adopter the
unfiltered sum was wrong by **725,714 bytes** against a worst real chain of 86,720. `sizeCliff` is
not the filter — it is the 4 MiB `CLAUDE.md` cliff's verdict, and `'loaded'` covers rows no launch
charges. `SUM()` also skips NULL, and an `'unknown-size'` row has no `bytes`, so count those beside
the sum — and a chain with no charged row sums to NULL, not 0, so wrap the sum in `COALESCE(…, 0)`.

🚨 **A TOKEN sum also needs `headerTokens` and the chain's own `preambleTokens`.** Claude Code
renders a one-line header (`Contents of <absolute path>(<kind>):`) before every charged file's
content, and a once-per-launch preamble before the first one — both real, both never in `bytes` or
`tokens` alone. `headerTokens` is a `claude_context_loads` column (per row); `preambleTokens` is a
`claude_context_chains` column (per CHAIN — it is charged once however many rows the chain loads, so
it is not repeated onto every load row). Reach it by correlated subquery, the same rule
`claude_context_chains`' one-row-per-location shape already forces:

```sql
SELECT l.chainId,
       COALESCE(SUM(CASE WHEN l.launchCharge = 'charged' THEN l.bytes END), 0) AS bytes,
       COALESCE(SUM(CASE WHEN l.launchCharge = 'charged' THEN l.tokens + l.headerTokens END), 0)
         + (SELECT c.preambleTokens FROM claude_context_chains c
             WHERE c.chainId = l.chainId LIMIT 1) AS tokens,
       SUM(l.launchCharge = 'unknown-size') AS unsized
  FROM claude_context_loads l
 GROUP BY l.chainId
```

## Standing Assertions That Gate CI (`vat resources check`)

A query answers a question once. `vat resources check` runs the questions a project decided were
worth asking **every time**, against the same projection, and fails the run when any error-severity
check is violated.

**`vat validate` runs these checks too**, as its `checks` phase, whenever `resources:` is
configured — every check, under the default bound below. So a declared check that errors, or whose
SQL no longer runs (`RESOURCE_CHECK_BROKEN`), fails `vat validate` as well. In a project with no markdown `vat validate` exits 1 whatever its checks say
("Nothing was examined: 0 resources", from its `resources` phase), so gate such a project on `vat resources check`.

### VAT's built-in checks run first, with or without a config file

A project that declares nothing still gets the **default set** — today three checks over
`.claude/rules/`, each covering the one before it:

- `claude-rule-glob-inert`, emitting [`CLAUDE_RULE_GLOB_INERT`](../../../../docs/validation-codes.md#claude_rule_glob_inert)
  at `info` for every `paths:` glob that matches no file in the tree.
- `claude-rule-frontmatter-invalid`, emitting [`CLAUDE_RULE_FRONTMATTER_INVALID`](../../../../docs/validation-codes.md#claude_rule_frontmatter_invalid)
  at `warning` for every rules file whose YAML frontmatter VAT could not read — it does not parse
  (an unquoted `- **/x/*.ts` is a YAML alias, the usual cause), or it parses to a sequence or a
  scalar rather than a mapping. Either way its globs never reach `claude_rule_patterns`, so the
  first check cannot see them.
- `claude-rule-link-unchecked`, emitting [`CLAUDE_RULE_LINK_UNCHECKED`](../../../../docs/validation-codes.md#claude_rule_link_unchecked)
  at `warning` for a rules file or rules directory that is a **symlink**. VAT realizes no link
  path, so such a rule has no pattern rows and no blob at all and the two checks above pass on it.
  Claude Code loads it when the link's target stays inside the root, skips it when the target
  resolves outside, and loads nothing when the link resolves to nothing; the finding says which.

Config only **adds** to that set or moves a severity in it; a directory with no
`vibe-agent-toolkit.config.yaml` runs exactly the same built-ins, which is what makes "default-on"
mean anything.

⛔ **A built-in is never SQL.** It is a TypeScript predicate over the projection's rows
(`BUILTIN_CHECKS` in `@vibe-agent-toolkit/resources`), so a default-on rule never makes a query
engine part of somebody's gate. Its SQL twin ships as documentation in `--help` and in the code's
entry in `validation-codes.md`, for you to copy into your own `resources.checks` and narrow —
under a name of its own: a declared check named like a built-in is refused at config load.

Three consequences worth knowing:

- Severity moves through the **code**, not through `CUSTOM:<name>`:
  `resources.validation.severity.CLAUDE_RULE_GLOB_INERT: ignore` (or `warning` / `error`).
- `--check <name>` takes a built-in name exactly as it takes a config key, and may be given more than once. It costs what that check
  costs, so use it to iterate. Broken files the check does not read are not reported: gate on a full
  run, not on `--check`.
- `data.checksRun` counts built-ins too, and each built-in's entry in `data.checks` carries
  `builtin: true`. A run that declares no checks of its own is **not** a refusal any more — you get
  a stderr warning, and `checksRun: 0` now means not even a built-in ran.

### Your own checks

Writing or porting a rule over many files? Load `vibe-agent-toolkit:vat-repo-checks` first: it says whether the rule is SQL, a map, a reduce or a
script, and which traps let a check pass on nothing.

Declare them under `resources.checks` in `vibe-agent-toolkit.config.yaml` — each is a description
plus one SQL statement selecting the rows that **VIOLATE** it:

```yaml
resources:
  checks:
    orphan-skills:
      description: Every SKILL.md must be referenced by a plugin
      sql: |
        SELECT rr.path AS path
        FROM resource_realizations rr
        WHERE rr.path LIKE '%/SKILL.md'
          AND rr.resourceId NOT IN (
            SELECT r.dstResource FROM edge_resolutions r WHERE r.dstKind = 'resource'
          )
      severity: error        # optional; error | warning | info (error is the default)
```

```bash
vat resources check                    # the built-ins plus every declared check
vat resources check --check orphan-skills        # just one, by its config key
vat resources check --check claude-rule-glob-inert   # just one, by its built-in name
vat resources check --format json      # honoured on the error path too
```

**Selecting rows means failing.** A check that returns no rows passes. This is the opposite of the
usual "assert true" reflex and it is the single most common authoring mistake — write the query
that finds what is wrong, not the one that confirms what is right.

**Four column names are reserved**, matched exactly and case-sensitively; every other column is
evidence — rendered into the message and published as the finding's `evidence` object:

| Column | Becomes | NULL or absent |
|---|---|---|
| `path` | text: the finding's `location` when it is one — a non-empty relative path with `/` separators inside the root (no leading `/`, no drive, no `..` out of the root, no `\` on Windows). Text that is no location (absolute, climbing, empty — `roots.path`, say) gives a finding with no location and stays as `evidence.path`; a value that is not text (a number, a BLOB) breaks the check | no location, no evidence entry |
| `finding_severity` | that row's severity: `error`, `warning` or `info` | the check's declared severity |
| `finding_line` | the finding's 1-based `line` | no line |
| `finding_column` | the finding's 1-based `column` — requires `finding_line` | no column |

A value a reserved column cannot mean — `finding_severity` `'high'`, `'Error'` or `'ignore'`, a
`finding_line` of `0` or `'3'`, a `finding_column` with no `finding_line` — fails the whole check as
`RESOURCE_CHECK_BROKEN`, naming the row and the value; its cost record carries `broken: true`
**with** `rows` (the statement ran, its rows could not be read). A column that nearly names a
reserved one — equal once case and `_` are removed (`Finding_Line`, `findingSeverity`), or the bare
`severity`, `line` or `column` — earns one stderr warning per check, stays evidence, and is listed
on that check's `data.checks` entry as `nearMisses: ['Finding_Line']` — read from the statement's
columns before it runs, so even a check that selected no rows, or threw, lists it.

No projection table has a `finding_*` column, so `SELECT *` or a join never sets one — a table's own
`severity`, `line` or `column` is plain evidence. Place a finding on purpose:
`SELECT r.path, b.line AS finding_line FROM …`.

**Reading the document.** Every finding one check produced — its violations and any
`RESOURCE_CHECK_BROKEN` / `RESOURCE_CHECK_EXAMINED_NOTHING` about it — carries `check: <name>`; a
finding about the whole run carries none. A declared check's violation also carries `evidence`
(the row minus the reserved columns, values as SQLite returned them; a BLOB or a non-finite number
such as `Infinity` as the message shows it). `vat validate`'s `checks` phase publishes the same findings unchanged.

An adopter's `resources.validation.severity` override on `CUSTOM:<name>` replaces the severity of
EVERY row of that check — it raises a row's `info` as well as lowering its `error`.

`severity` on a check is `error` | `warning` | `info` — there is no `ignore` here; to silence a
check an adopter overrides its `CUSTOM:<name>` code through `resources.validation.severity`
(which does accept `ignore`). `RESOURCE_CHECK_BROKEN` is **not overridable** at all: a run that did
not complete cannot be downgraded to a warning, because the green would mean nothing.

**A check that stays fast** asks once for a list: `(root, path, ordinal) NOT IN (SELECT root, path, ordinal FROM ts_import_targets)`. A `NOT EXISTS` on `ts_import_targets` or
`ts_program_files` that names no `config` reads the whole root again for each row. And read each `WITH` term once where you can: on Node 24.24, terms that each read the one before
twice are refused at 9 levels ("nested too deep"), `MATERIALIZED` or not.

**A rule about where text stands needs no script,** only the search VAT ships:

```yaml
resources:
  maps:
    repo_text:
      module: vat:text-search
      include: ['src/**/*.{ts,tsx}', 'docs/**']
      parameters:
        patterns:
          home_path: { match: '/(Users|home)/[a-z]' }
  checks:
    no-home-paths:
      description: No file names a person's home folder
      sql: SELECT path, line AS finding_line FROM repo_text__home_path
```

Each pattern is a table with the line and column of every match, never the text that matched, and runs over the whole file, so `\s` crosses line breaks. Exclude the file that holds the patterns.

**A rule about how a file is written takes a map of your own.** Its `input.kinds` says what it is given:

- `raw`: the text, for a value read out of it.
- `json`, `jsonc`, `jsonl`, `yaml`: the file parsed, with lines, repeated keys and aliases. An object's `entries` are `{ key, value }`, both nodes; a key's line is `positionAt(key.start).line`.
- `ts`, `tsx`, `dts`, `js`: TypeScript's own tree, with `declarationsOf(name)`, what the file declares for a name, and `globalStatus(name)`, whether a use may be the global of that name
  (null, which a rule skips, for what is no use of a name).
- `markdown`: the `mdast` tree and `fences`, the fenced blocks: each has `info`, `text`, `parse('yaml')` (null when VAT cannot read it as that kind) and a `positionAt` that answers with the place in the file.

An `include` glob whose files are all of kinds the map does not list is a `MAP_GLOB_KIND_MISMATCH` warning: `*.tsx` with `ts` alone. One that gives the map any file is not reported: `*.{ts,tsx}` with `ts` alone skips each `.tsx` in silence while it finds a `.ts`. Write two globs to be told.

Globs are case-sensitive, and nothing reports a file they miss (`*.json` and `a.JSON`): [a check that does](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#vat-resources-check-path).
The path decides the kind, so a map of scripts has each one parsed, also one it has no use for. The [package's README](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/vibe-agent-toolkit/README.md#writing-a-map) has a map to copy for each: two of TypeScript, one each of
text, YAML and Markdown. [The guide](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#maps-rows-of-your-own) has every key, rule and limit, and two rules to copy: an
[allowance list whose lines must still be needed](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#an-allowance-list-whose-lines-must-still-be-needed), in SQL alone, and
[a map that leaves the last step to a reduce](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#a-map-that-leaves-the-last-step-to-a-reduce).

### A rule over several files: a map, a reduce and a check

When a rule follows a chain from file to file (what depends on what, however far) and is to say which way it went, split it in three:

- A **map** is a module that turns ONE file into rows. It never sees another file. Its rows are stored, so a later run maps only the files that changed.
- A **reduce** is a module that turns rows of ALL files into rows. It gets them from SQL statements in config, one for each list
  it declares under `input.rows`. It runs on every run in which a check or a query reaches it.
- A **check** is SQL over the tables of either, each named `<map or reduce>__<table>`. A map's or reduce's name is two words or more joined by `_`.

A use may lie inside its own declaration, so a map that follows `declarationsOf` into bodies puts them on a list and reads each later, once, or it loses rows
without a word.

An `include` that lists packages by hand misses the next one. This check finds each package of which the map `long_lines_raw` reads no file:

```sql
SELECT path FROM workspace_packages
WHERE NOT workspaceRoot AND NOT EXISTS (SELECT 1 FROM long_lines_raw__routes r WHERE r.path GLOB dir || '/*')
```

For a rule about what imports what, start from `ts_imports` and `ts_import_targets` ([an example](#a-rule-that-follows-imports)), not from a map.

To know only WHAT is reached, `WITH RECURSIVE` in the check is enough. Write a reduce when you need the path itself, or a result SQL
cannot build up. A rule that one map and SQL can say needs none.

Three limits decide what the tables can hold, so count first ([all of them](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#what-a-map-may-keep-and-use)):

- **Free text, one file:** half the file's size, less its indentation and line breaks, plus 256 bytes.
- **Rows, one file:** 16,384, all tables of the map together.
- **Rows into a reduce:** 1,000,000 for each root, all its lists together.

So do not copy what VAT has rows of, such as imports and re-exports (`ts_imports`, `ts__exports`), and write a set that many rows share once, in a table of its own.

This example finds services that need each other in a loop. `services/a.yaml` says `name: a` and `needs: [b]`; `b.yaml` needs `a` back.

```ts
// tools/service-needs.map.ts
import { defineMap } from 'vibe-agent-toolkit/authoring';

/** What each service says it needs, and on which line. */
export default defineMap({
  input: { kinds: ['yaml'] },
  tables: {
    needs: { service: { type: 'text', max: 64 }, target: { type: 'text', max: 64 }, line: { type: 'integer' } },
  },
  map: ({ tree, nodeAt, positionAt }) => ({
    needs: tree.documents.flatMap((document) => {
      const service = nodeAt(document, 'name')?.value;
      const targets = nodeAt(document, 'needs')?.value;
      if (typeof service !== 'string' || !Array.isArray(targets)) return [];
      return targets.flatMap((target: unknown, index) => {
        const at = nodeAt(document, 'needs', index);
        return typeof target === 'string' && at !== null ? [{ service, target, line: positionAt(at.start).line }] : [];
      });
    }),
  }),
});
```

```ts
// tools/service-loops.reduce.ts
import { defineReduce } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text' } as const;

/** Every need that leads back to the service that has it. */
export default defineReduce({
  input: { rows: { needs: { path: text, service: text, target: text, line: { type: 'integer' } } } },
  tables: { loops: { path: { type: 'text', max: 1024 }, line: { type: 'integer' }, loop: { type: 'text', max: 512 } } },
  reduce({ rows, bounded }) {
    const needsOf = new Map<string, string[]>();
    for (const { service, target } of rows.needs) needsOf.set(service, [...(needsOf.get(service) ?? []), target]);
    const loops = rows.needs.flatMap(({ path, service, target, line }) => {
      const cameFrom = new Map([[target, service]]);
      for (const name of cameFrom.keys()) { // also visits the names added below
        for (const next of needsOf.get(name) ?? []) if (!cameFrom.has(next)) cameFrom.set(next, name);
      }
      let at = cameFrom.get(service);
      if (at === undefined) return [];
      let loop = service;
      for (; at !== undefined && at !== service; at = cameFrom.get(at)) loop = `${at} > ${loop}`;
      return [{ path, line, loop: bounded(`${service} > ${loop}`, 512).text }];
    });
    return { loops };
  },
});
```

```yaml
# vibe-agent-toolkit.config.yaml
resources:
  maps:
    service_needs:
      module: ./tools/service-needs.map.ts
      include: ['services/*.yaml']
  reduces:
    service_loops:
      module: ./tools/service-loops.reduce.ts
      rows:
        needs: SELECT root, path, service, target, line FROM service_needs__needs
  checks:
    no-service-loops:
      description: No service needs itself through others
      sql: SELECT path, line AS finding_line, loop FROM service_loops__loops
      examined: SELECT count(*) FROM service_needs__needs
```

The finding is at `services/a.yaml` line 2, with `loop: a > b > a` as its evidence. VAT adds `root` and `path` to a map's rows but only
`root` to a reduce's, so a reduce that is to name a file asks for `path` and gives it back.
Declare `examined` over the reduce's input: VAT's own count does not see a `rows` statement that selects nothing.

Test each piece alone before the whole. All three functions take the config file, so a piece runs with its real module and parameters:

```js
// test/service-loops.test.mjs
import assert from 'node:assert/strict';
import { runCheckOnFiles, runMapOnText, runReduceOnRows } from 'vibe-agent-toolkit/testing';

const config = new URL('../vibe-agent-toolkit.config.yaml', import.meta.url);

// The map, on one text.
const mapped = await runMapOnText({ config, map: 'service_needs', kind: 'yaml', text: 'name: b\nneeds:\n  - a\n' });
assert.deepEqual(mapped, { outcome: 'rows', tables: { needs: [{ service: 'b', target: 'a', line: 3 }] }, printed: [] });

// The reduce, on rows, without the SQL that gets them in a run.
const need = (service, target) => ({ path: `services/${service}.yaml`, service, target, line: 2 });
const reduced = await runReduceOnRows({ config, reduce: 'service_loops', rows: { needs: [need('a', 'b'), need('b', 'a'), need('c', 'a')] } });
assert.equal(reduced.outcome, 'rows');
assert.deepEqual(reduced.tables.loops.map(({ loop }) => loop), ['a > b > a', 'b > a > b']);

// All of it, SQL too, on files: some that break the rule, and some that keep it.
const looped = await runCheckOnFiles({ config, check: 'no-service-loops', files: { 'services/a.yaml': 'name: a\nneeds: [b]\n', 'services/b.yaml': 'name: b\nneeds: [a]\n' } });
assert.equal(looped.outcome, 'failed');
assert.deepEqual(looped.rows[0], { path: 'services/a.yaml', finding_line: 2, loop: 'a > b > a' });
const straight = await runCheckOnFiles({ config, check: 'no-service-loops', files: { 'services/a.yaml': 'name: a\nneeds: [b]\n' } });
assert.equal(straight.outcome, 'passed');
```

Prove both ways: files that break the rule must fail, and files that keep it must pass. Assert `outcome` before `rows`: a `broken` check mostly has no rows, just as one that found nothing.
A check that reads `ts_import_targets` needs a `package.json` among its files whose script runs `tsc` over a `tsconfig.json` that includes the others, or it can pass on a file it should report. It
needs a file for each `include` glob of your `data` block too. [What else to assert, and why](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#testing-a-check-a-map-or-a-reduce). The project needs `vibe-agent-toolkit` in its `devDependencies`.

**When a piece fails,** its code is in `code` of the test's result or of one of its `findings`, and at `reason.refusal` of a report's
`RESOURCE_CHECK_BROKEN`. For a file a map failed on, the finding is `MAP_FILE_NO_ROWS`, and the code is in its message. Fix it first, because a rule about what is missing may report falsely without that file's rows. `MAP_UNUSED` warns of a map or reduce no check reaches.

| Code | What it asks of you |
|---|---|
| `CONFIG_INVALID` | Fix what you wrote. The module does not compile or stops as it loads; `parameters` do not fit; `rows` and `input.rows` name different lists; a statement of a reduce names a column that is not there, does not select exactly the declared columns, or calls a function like `random()`; or no file reaches the map: fix `include`, or set `allowEmpty: true` on the map if that is right. |
| `RESOURCE_CHECK_BROKEN` with no `reason.refusal` | Fix the check's own SQL. |
| `MAP_FAILED` | Fix the map, or `exclude` the file it is not for. It threw on that file or gave a row its `tables` do not allow, such as a text longer than `max`: cut it with `bounded`, or raise `max`. |
| `INPUT_UNREADABLE`, message holding `REDUCE_FAILED` | The same for a reduce, over the rows of this run. Fix the module if it threw or gave a wrong row; fix the statement if a value it selects is not of the declared type, or allow it with `nullable: true`. |
| `DATA_PARSE_ERROR`, `TS_PARSE_ERROR` | Fix the file, or `exclude` it: it does not parse. |
| `PARSE_LIMIT_EXCEEDED` | Do what its message says: give fewer or shorter rows, or `exclude` the file. |
| `MAP_CREDENTIAL_FILE` | `exclude` the file: VAT does not show a file that may hold secrets to a map that keeps its text. |
| `RUN_INCOMPLETE` | Run again: the reduce ran out of time or lost its thread. If it stays, the reduce is too slow for its rows: select fewer. |

Modules are held to strict rules: git content of this repository; relative imports with the extension the file has (`./shared.ts`); from a package only types, `defineMap` and `defineReduce`; no clock, file
or network; and no TypeScript that leaves more than types to take out (a constructor's `private name: string`, an `enum`, a `namespace`). A run does not check types: run
`tsc` first, with `strict`, `noEmit`, `module: nodenext`, `allowImportingTsExtensions` and `erasableSyntaxOnly`. A reduce's statements may call only functions with a fixed
answer, so no `random()` and no `date('now')`.

### A rule that follows imports

`ts_import_targets` has the file each import leads to. This is a whole rule over it, that nothing `site/` imports, however far, is in `server/`:

```yaml
resources:
  reduces:
    site_imports:
      module: ./tools/site-imports.reduce.ts
      rows:
        steps: |
          SELECT DISTINCT root, path, ordinal, target, targetKind AS kind FROM ts_import_targets
          UNION ALL
          SELECT *, NULL, 'unanswered' FROM (
            SELECT root, path, ordinal FROM ts_imports WHERE kind <> 'ambient' AND NOT builtin
            EXCEPT
            SELECT root, path, ordinal FROM ts_import_targets)
  checks:
    site-without-server:
      description: Nothing that site/ imports, however far, is in server/
      sql: |
        SELECT path, line AS finding_line, specifier, target, f.kind
        FROM site_imports__found f JOIN ts_imports USING (root, path, ordinal)
      examined: SELECT count(*) FROM ts_imports WHERE path GLOB 'site/*'
```

```ts
// tools/site-imports.reduce.ts
import { defineReduce } from 'vibe-agent-toolkit/authoring';

const text = { type: 'text', max: 1024 } as const;
/** The kinds of an import without a target that this rule passes over. */
const PASSED = ['external', 'builtin', 'lib'];

export default defineReduce({
  input: { rows: { steps: { path: { type: 'text' }, ordinal: { type: 'integer' }, target: { type: 'text', nullable: true }, kind: { type: 'text' } } } },
  tables: { found: { path: text, ordinal: { type: 'integer' }, target: { ...text, nullable: true }, kind: text } },
  reduce({ rows }) {
    const stepsOf = Map.groupBy(rows.steps, ({ path }) => path);
    const files = new Set([...stepsOf.keys()].filter((path) => path.startsWith('site/')));
    const found: typeof rows.steps[number][] = [];
    for (const file of files) { // also visits the files added below
      for (const step of stepsOf.get(file) ?? []) {
        if (step.target === null ? !PASSED.includes(step.kind) : step.target.startsWith('server/')) found.push(step);
        else if (step.target !== null) files.add(step.target);
      }
    }
    return { found };
  },
});
```

It follows the imports that VAT resolves to a file of the repository, and reports those that VAT could not resolve. Those have no `target`, and their `kind` says why:

- `memberUndeclared`: a workspace package that no `package.json` above the file declares.
- `outputUnmapped`: one whose build output no config makes. If git has that output file, it is the `target`, and the rule follows it.
- `unresolved`: a file that is not there, or that the compiler does not read, such as CSS or an image.
- `unanswered`, this statement's own word: an import in a file that no config compiles (a `package.json` script or `resources.typescript.configs` names the configs), or one the compiler does not follow, such as
  `createRequire`.

It passes over `external`, a bare name that is no workspace member and that no `paths` matches: also a `file:` or `link:` dependency, a bundler's alias, and a name in your own scope that no member has, such as a package since
removed. An import only of types counts too: [the README has the wrapper that leaves those out](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/vibe-agent-toolkit/README.md#a-rule-that-follows-imports). Do not leave them out with `NOT (...)` over `typeOnlyNamed` or `namedBindings`,
which are null for `import './a.js'` and `export * from`: the rule then passes on those. It does not see `.vue` or `.svelte` files, or what only asks where a file is (`require.resolve('a')`). The answers are the compiler's: a `.d.ts` may stand for a file that imports more.

`ts_*` tables are by path and `ts__*` tables by a file's text, so use `ts_*`. Only for what they lack, such as the names a file exports or imports,
join `ts__routes` on `blob` and `variant` for the path. `blob` is VAT's own cache key, for joins only.
For all that a module exports, through `export *`, copy [the guide's query](https://github.com/jdutton/vibe-agent-toolkit/blob/main/packages/cli/docs/resources.md#vat-resources-query-sql-path).
This finds each name a file re-exports with `export ... from` at its top level, and what it is from:

```sql
SELECT path, e.line AS finding_line, name, specifier
FROM ts__exports e
JOIN ts__routes USING (blob, variant)
JOIN ts__imports i ON i.blob = e.blob AND i.variant = e.variant AND i.ordinal = e.import
WHERE e.kind IN ('reexport', 'star', 'namespace')
ORDER BY path, e.seq
```

`ts__import_names` joins `ts__routes` the same way, and its `import` is the `ordinal` of its `ts__imports` row. A name imported and then exported
(`import { a } from './a.js'; export { a }`) is no `export ... from`: join the two tables on `blob`, `variant` and `local`.

### Declare what a check examined — an empty scan never passes

Zero rows is a check's pass, so zero violations over a thousand files and zero over nothing look
identical, and the run's `examined` (the whole population) cannot see one check whose `WHERE`
matches nothing. Give a check its own denominator with `examined:` — a second statement returning
ONE COUNT of what the check ranged over:

```yaml
skills-have-owners:
  description: Every skill names an owner
  sql: SELECT path FROM resource_realizations WHERE path LIKE 'skills/%' AND …
  examined: SELECT COUNT(*) FROM resource_realizations WHERE path LIKE 'skills/%'
  # allowEmpty: true   # only when zero skills is a legitimate answer
```

- The count lands on the check's `data.checks` entry as `examined` — present exactly when declared
  and the statement completed, never `0` as a placeholder.
- `examined: 0` fails the run as `RESOURCE_CHECK_EXAMINED_NOTHING` (error, **not overridable**),
  naming the check; its violations are still reported. The entry then carries
  `examinedNothing: true` — present exactly when that finding is.
- `allowEmpty: true` makes zero legitimate and is published on every entry of that check. Without
  `examined` it is refused at config load.
- The examined statement obeys every rule `sql` does, is charged to the check's `durationSecs` and
  bounded by `--budget`; if it fails, the check is `RESOURCE_CHECK_BROKEN` and none of its rows are
  reported. Same behaviour in `vat validate`'s `checks` phase.
- Anything but exactly one row with one column holding a non-negative integer, as `SELECT COUNT(*)`
  returns, is
  `RESOURCE_CHECK_BROKEN` too; the finding's `reason` is
  `{ statement: 'examined', rows, columns?, value?, allowed }`.
- ⚠️ `examined` is OPTIONAL, so a check that declares none **can pass over an empty population** —
  nothing refuses it. Declare it on every check; a consumer that needs the guarantee can require
  an `examined` key on each `data.checks` entry that is neither `builtin` nor `broken`.
- `examined` cannot see CTEs defined in `sql`. Write a shared population once in `with:` (CTE
  definitions, no `WITH` keyword): VAT prepends `WITH <with>` to both statements, merging into a
  statement's own leading `WITH` (`WITH RECURSIVE` when either side is).

  ```yaml
  with: pop AS (SELECT path FROM data__routes WHERE state = 'facts')
  sql: SELECT path FROM pop WHERE …
  examined: SELECT COUNT(*) FROM pop
  ```

  A CTE name defined in both `with:` and a statement's own `WITH`, or `with:` holding anything but
  definitions, is `CONFIG_INVALID` at config load.

### A size ratchet is a check with its baseline inline

"No file may grow past its recorded size" needs no new mechanism: carry the baseline as a
`VALUES` CTE and select what grew. Shrinking a file never fails; lowering a ceiling is an edit to
the config.

```yaml
resources:
  checks:
    claude-md-ratchet:
      description: No CLAUDE.md grows past its recorded size
      sql: |
        WITH baseline(path, ceiling) AS (VALUES ('CLAUDE.md', 6200), ('packages/cli/CLAUDE.md', 3900))
        SELECT r.path, b.bytes, baseline.ceiling
          FROM baseline
          JOIN resource_realizations r ON r.path = baseline.path
          JOIN blobs b ON b.contentKey = r.contentKey
         WHERE b.bytes > baseline.ceiling
```

⚠️ There is no `--seed` yet: the baseline is written and lowered by hand. A path the tree no
longer holds simply drops out of the join, so delete its baseline row with the file.

### The `--budget` bound, and why it exists

Adopter SQL can be unbounded — a recursive CTE with no termination will spin in native SQLite
forever, and no in-process remedy stops it (`worker.terminate()` never resolves against a thread
blocked in native code, and installing a signal handler *removes* the Ctrl-C that currently works).
So `check` runs the work in a child process under a watchdog:

```bash
vat resources check --budget 60    # kill after 60s without completing a unit of work
vat resources check --budget 0     # remove the bound; CAN then hang forever
```

**Default 300 s, and it is time WITHOUT PROGRESS, not total runtime.** ⚠️ In practice those are
nearly the same thing today: the population reports only when it is done, so for a cold run the
budget IS effectively a total-runtime bound (it also reports each file a map runs on, each load of a map's or reduce's module and each reduce is a unit of its own, and a run
that finds its cache failed, or too full for the rows of data and TypeScript files, reports each file from then on). Size it against your population, not against your SQL —
on a large adopter tree the population is essentially the whole check run while the SQL itself is
milliseconds; `vat resources check --help` states the reference timings.

`vat validate`'s `checks` phase always runs under the default, and has no way to raise it: a larger
`--budget` lets the checks pass under `vat resources check`, not under `vat validate`.

A killed or crashed run is still evidence: checks that completed keep their per-rule row counts, and
the report names the rule that was in flight. It **never exits 0** — not on a watchdog kill, not on
a child that died of its own memory.

`vat resources query` takes the same flag, opt-in: it has **no** default bound, because a query
is typed at a keyboard where Ctrl-C works. Ask for one when the statement might run away:

```bash
vat resources query --budget 30 'SELECT ...'   # child process, killed after 30s without progress
```

A query killed or dead before it finished has no answer, so it is refused as `RUN_INCOMPLETE`
(exit 2), never published as a partial result. One statement is one unit: a healthy statement
slower than the budget is killed too. Without `--budget`, nothing changes: one process, as before.

⛔ `check` deliberately does **not** preflight-compile its SQL the way `query` does. A check that
cannot run must surface as a `RESOURCE_CHECK_BROKEN` finding inside a document that also reports the
corpus size, not as a bare throw.

## A File Can Belong to Multiple Collections

If a file matches multiple `include` patterns, **all matching schemas are validated**.
Validation fails if any schema fails.

## Schema Path Formats

```yaml
frontmatterSchema: "./schemas/system.schema.json"          # relative to config
frontmatterSchema: "/absolute/path/schema.json"            # absolute
frontmatterSchema: "@vibe-agent-toolkit/agent-skills/..."  # npm package export
```

## Splitting a Schema Across Files (`$ref`) and `strictSchema`

A schema may `$ref` other JSON or YAML schema files (`"$ref": "./common.json#/$defs/title"`). **A
`$ref` to another file is found from the folder of the file that wrote it** (where it really is, so
a package file finds its `$ref`s beside itself): as a relative path first, then as an npm package
path. **An `$id` names a schema but never locates a file**: files with `https` or relative top-level
`$id`s still find their neighbours. An `$id` that would send other JSON Schema tools to another
folder (a nested `"$id": "sub/s.json"`) is refused, as are two files known by one name. Every
`$ref` a loaded file holds is followed, used or not: one naming no file is refused even in an unused
`$defs` entry. `$anchor` and `$dynamicRef` work. An absolute `$ref` resolves only
to a schema already loaded under that name, or a meta-schema Ajv holds; VAT never fetches, and a
network path (`//host/...`) is refused unopened. A `$ref` that does not load, or a closure that does
not compile (a missing fragment, a duplicate `$id`, a file declaring another draft), is
`FRONTMATTER_SCHEMA_ERROR` naming the ref and its file. `uri-reference` fields defined in a
`$ref`-ed file are link-checked and rewritten like any other; `permissive` mode covers every file.

`validation.strictSchema: true` sets Ajv's `strictSchema` option (only), so an unknown `format` or
keyword is a `FRONTMATTER_SCHEMA_ERROR` instead of silently ignored. `vat doctor`
loads and compiles each collection's whole closure. Details:
`docs/guides/collection-validation.md`.

## Checking Data Files (`dataSchema`)

`validation.dataSchema` is the sibling of `frontmatterSchema` for JSON, JSONC, JSON Lines and YAML files. A collection claims a data file when the file has a data extension and the collection's own `include`/`exclude` globs match it. No `resources.include` entry is needed.

```yaml
resources:
  collections:
    configs:
      include: ["config/**/*.json", "config/**/*.yaml"]
      validation:
        dataSchema: schemas/config.json
        mode: strict
```

For the claim, an `include` or `exclude` entry is a path inside the project root (`config/*.json` is the root's `config/`, never `packages/x/config/`); one with no glob character names a directory (every data file under it) or a file; a bare `*.json` matches at any depth, so anchor it as `config/*.json`. A gitignored file in a git working tree is never claimed. Every YAML document in a file is checked, and every record (non-blank line) of a `.jsonl` or `.ndjson` file, each at its own line; YAML merge keys are not expanded. Same schema paths, `$ref` and `strictSchema` as `frontmatterSchema`. The default `permissive` mode opens object schemas (`additionalProperties: false` does not hold), so set `mode: strict` to keep data objects closed. Three codes:

- `DATA_SCHEMA_ERROR`: a claimed file fails the schema, or the schema fails to load or compile.
- `DATA_SCHEMA_UNVALIDATED`: a claimed file has no value to check (routed away, credentials, partial `.npmrc` or `.yarnrc.yml`, a symbolic link, a file the run could not read, a repeated YAML key or two keys VAT cannot tell apart, a parse error or limit, such as a JSON Lines record that is not one JSON value). Never a pass. Credentials and partial are properties of the file, so leave those files out of the collection; a routed-away file is checked once it leaves `resources.extractors.data.exclude`.
- `DATA_SCHEMA_INERT` (warning): the collection claims no data file in a whole-project run (no path argument, or the project root).

Details: `docs/guides/collection-validation.md` (Data files) and [Data Schema Codes](../../../../docs/validation-codes.md#data-schema-codes).

## Adding a New Doc Type

1. Create `schemas/<type>.schema.json` with `required` fields
2. Add a collection entry in `vibe-agent-toolkit.config.yaml`
3. Run `vat resources validate` — any existing docs missing required fields will be flagged
4. Fix frontmatter in existing docs, then CI is clean

## Recommend `format: "uri-reference"` for path-shaped frontmatter fields

When designing a schema for a knowledge-base collection that references other files (e.g., `parent_prd`, `supersedes`, `adr_citations[*].adr`, `artifacts`), declare `format: "uri-reference"` on the field. VAT will then validate those values against the file system using the same engine as markdown link checking — broken paths, missing anchors and gitignore violations produce errors (`FRONTMATTER_LINK_BROKEN`, `FRONTMATTER_ANCHOR_MISSING`, `FRONTMATTER_LINK_TO_GITIGNORED`); an unknown URI scheme produces a warning (`FRONTMATTER_UNKNOWN_LINK`).

To require local committed files (no absolute URLs), add a `pattern` excluding scheme prefixes. Standard JSON Schema; stays portable.

VAT walks four URI-family formats: `uri-reference`, `uri`, `iri-reference`, `iri`. `uri-template` (RFC 6570) is intentionally NOT walked — templated values contain placeholders.

Absolute `http(s)` URLs in URI-reference fields are checked with the other external links, only when you run `vat resources validate --check-external-urls`. No config setting turns that check on: `checkUrlLinks` and `externalUrls` under a collection's `validation` are accepted but have no effect.

Opt-out: `checkFrontmatterLinks: false` per collection, or `--no-check-frontmatter-links` on the CLI.

## Per-code severity and allow (`resources.validation`)

Every resources finding is a registry code (e.g. `LINK_BROKEN_FILE`, `FRONTMATTER_SCHEMA_ERROR`, `EXTERNAL_URL_DEAD`) with a default severity. Tune them per-code under `resources.validation`:

```yaml
resources:
  validation:
    severity:
      EXTERNAL_URL_DEAD: ignore     # silence dead external links entirely
      LINK_UNKNOWN: error           # promote unclassified links to build-failing
    allow:
      LINK_TO_GITIGNORED:           # keyed by code; value is a list of allow entries
        - paths: ["docs/internal/**"]
          reason: "internal-only notes, intentionally gitignored"
```

`severity` accepts `error | warning | info | ignore`. External-URL findings default to `warning` and never fail the build on their own — promote them to `error` here if you want network checks to gate CI. `allow` is keyed by code; each entry's `paths` (glob list, default `**/*`) and `reason` suppress that code for matching files rather than disabling it globally. Add `expires` (a date string) to flag the allowance for re-review.

## Annotating Frontmatter Schemas with Zod 4

If your project generates JSON Schemas from Zod (via `z.toJSONSchema()`), annotate frontmatter fields that hold links with the appropriate `format` so VAT's link validator picks them up:

```typescript
import { z } from 'zod';

const PrdFrontmatter = z.object({
  spec_ref:   z.string().meta({ format: 'uri-reference' }),   // repo-relative or absolute
  roadmap:    z.url().meta({ format: 'uri' }),                // full URL only
  doc_anchor: z.string().meta({ format: 'json-pointer' }),    // JSON Pointer
});
```

`format` values VAT walks for link validation: `uri`, `uri-reference`, `iri`, `iri-reference`. `uri-template` (RFC 6570) is intentionally NOT walked — templated values contain placeholders.

**Zod 3 users:** `.meta()` does not exist in Zod 3. Either upgrade your schema-generation step to Zod 4 (runtime consumers can stay on Zod 3 via peer dependency + common-subset usage), or post-process the generated JSON Schema to inject `format` on the relevant field paths.

**Tip:** `format` is advisory in JSON Schema; pair it with a `pattern` regex when you also need parse-time rejection of invalid inputs.

## URI-references in frontmatter

VAT validates frontmatter fields whose schema position has `format: uri-reference`
(or `uri`, `iri-reference`, `iri`) against the same rules as body links:

- Leading-`/` is RFC 3986 §4.2 absolute-path reference — resolved against
  the project root. Same semantics as body links.
- Anchor fragments and external URLs are accepted; broken local refs error.
- Inline comments on URI-ref fields are **preserved** when any tool rewrites
  the file via `openFrontmatter` (VAT packager, hand-rolled adopter scripts).

Example:

```yaml
---
parent_spec: /docs/specs/foo.md  # the spec this one supersedes
adrs-cited:
  - /docs/adrs/0007-storage.md  # primary reference
  - /docs/adrs/0011-snapshot.md  # impacted by storage choice
---
```

Schema:

```json
{
  "type": "object",
  "properties": {
    "parent_spec": { "type": "string", "format": "uri-reference" },
    "adrs-cited": {
      "type": "array",
      "items": { "type": "string", "format": "uri-reference" }
    }
  }
}
```

For tools that **modify** frontmatter (not just validate it), see
[[markdown-rewriting]].

## Validation Output

`vat resources validate` publishes the shared report envelope:

```yaml
status: ok
examined: 47
findings: []
summary: { errors: 0, warnings: 0, info: 0 }
gate: { strict: false }
durationMs: 230
data:
  root: /abs/path/to/project
  collections:
    systems:
      resourceCount: 7
      hasSchema: true
      validationMode: permissive
      filesWithErrors: 0
      summary: { errors: 0, warnings: 0, info: 0 }
```

On issues `status` is `findings` and every finding is listed flat in `findings`
(`{code, severity, message, location, line?}`, `location` relative to `data.root`);
`summary` counts them by severity, and the run exits 1 only for an error-severity one.
`examined: 0` is refused (`RESOURCE_CHECK_BROKEN`). The field list is in
`vat resources validate --help`; `--format text` prints one
`location:line: severity: message [code]` line per finding for editor navigation.
