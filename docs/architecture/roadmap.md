# Roadmap

What VAT plans to build next, across every package, in priority order, and what has been placed
later or declined, each with what would change that. None carries a date. An item leaves this
file in the change that delivers it; git history holds what shipped.

Package-local detail stays with its package and is linked from here, never copied:
the lab's stages ([`packages/lab/docs/roadmap.md`](../../packages/lab/docs/roadmap.md)), the fact
store's deferred items ([Fact Extractors, Deferred](./fact-extractors.md#deferred)) and RAG's
([RAG, Future Enhancements](./rag.md#future-enhancements)). Open defects are in
[`known-defects.md`](../contributing/known-defects.md), not here.

## In front

### Warm runs that pay for the files that changed

An edit moves the git tree key, so the next run misses the whole stored extent. In a cached
validation run, stored per-file rows are reused by content key and git-held files are keyed from
git's snapshot with no read, so VAT reads and parses only the edited files, but it still rebuilds
the extent and the multi-file layer from those rows and still opens every member once for its
readability check. Goal: the developer edit loop, and every pull-request CI run that restores the
default branch's cache, pay for the changed files only. The lab measures it: an edit arm beside a
clean warm arm in one invocation, judged by the gap between them. Each step is gated in tests by
work counters, never by time.

1. **Reuse stored per-file rows on a miss.** One predicate decides which content keys the store
   covers. The extent and the multi-file layer are rebuilt from stored rows, and only uncovered
   files are parsed. Two concurrent writers keep the key ledger and the rows consistent, and a
   read torn between tiers yields a miss, never a wrong answer. Proof: parse lookups at most the
   number of edited files; an independent oracle, against the store being off, that no stale row
   is served; every member read at most once.
2. **Keep the overlapped checks child after a written miss.** Today a miss that writes the store
   turns the overlap off. Its design is reopened and is reviewed against the code before it is
   built.
3. **Typed content identity and Git LFS in the store key.** One `ContentKey` type with one parser,
   one formatter and one total order. LFS content joins the key, so `git lfs pull` makes the next
   run miss.
4. **Modification times in the realizations table.** Breaking. It ships in the release that carries
   the content-key changes: one cold start and one changelog of every breaking change.

### More built-in rows

Every parser is reached through the one parser-kind router
([`projection/router.ts`](../../packages/resources/src/projection/router.ts)), which makes these
additive. The parse capabilities a parser implements and the load-boundary rule it must keep are in
[Parsers and Load Boundaries](./parsers-and-load-boundaries.md). Kinds a project parses itself are
adopter maps (item 8).

5. **Structured-data rows.** Workspace packages (`package.json` workspaces) as rows, on typed
   content keys (item 3), beside the JSON, JSONC, JSON Lines and YAML rows already built (the `data__*`
   relations, with their own coverage owner and byte budget).

### Map and reduce: guards as maps over one parse and reduces over the facts

The shape is in [Fact Extractors: map and reduce](./fact-extractors.md#the-shape-map-and-reduce). A
project's slow guards that sweep the whole repository decompose into per-file maps on VAT's one parse
and a reduce over their facts, cached at the grain of the change. Goal: such a guard runs warm at
about the cost of the files that changed, and a project whose statements name no stored reduce or
adopter map pays nothing for them. Ported checks run in one VAT invocation per guard run, so VAT's
fixed warm cost is paid once; it is measured as its own figure, in CI. Each item is gated by work
counters and by a stored-against-cold differential, and reports cold and warm cost, before and
after, and the size of one store. In order, proven first; each item names the class of guards it
lets a project delete, and a guard that needs a later item's part waits for it:

7. **Package entry points and extra configs.** Each workspace package's `exports` and `bin`
   entries resolved to files, a stored reduce per package and (conditions, `moduleResolution`)
   pair, computed only when named; a `bin` path into build output is mapped back to its source
   through the output map. The config list half is built: `resources.typescript.configs` names extra
   tsconfig files to resolve (a build that runs `tsc -p` outside a package script), each a path
   through `resolveAssetReference`, refused `TSCONFIG_DECLARED_OUTSIDE_ROOT` or
   `TSCONFIG_DECLARED_MISSING` when it is under no root or not git content. With the stored reduces already built, they let a project delete the
   guards that also need package entry points or a build's own configs, starting with the check
   that shipping code never imports a devDependency.
8. **The adopter map contract.** A project names a map in config: its code, the kinds it consumes
   (one or several) and the paths it applies to, which together are its routing, its parameters
   (stated, or from a relation that needs no parse of a file of any kind the map consumes;
   data-instance relations (`data__*`, and `workspace_*` and `tsconfig_*` derived from them) count
   as parsing every data kind (`json`, `jsonc`, `jsonl`, `yaml`, `ini`, `yarnrc`)), and its declared tables.
   It runs on the one parse per file per kind, cached per map under its
   [row-set identity](./fact-extractors.md#row-set-identity), held to the purity guards, and
   demanded only by name. For a kind VAT does not parse, a parser map turns the bytes into a tree
   that any number of consumer maps share, each cached and failing alone; this replaces the
   custom-parser item. Proven on a string-literal map shared by two literal guards, and on a
   text-pattern map over several kinds. With it, a project deletes its per-file syntax and
   text-scan guards, and, with the resolved graph and SQL reachability, its import-boundary guards.
   - **Open: a map that builds on another map's rows for the same file.** Today's design shares only
     the parse, so a test-file map cannot read the imports the built-in map already found. It would
     name the maps it builds on (no cycles), its key would include their identities, and a lower
     map's failure would fail it for that file. Same file only: a map that read another file's facts
     would be a reduce, and an edit there would leave its row stale. What would settle it: the
     built-output check below, whose map needs the import a name is bound to.
9. **Code reduces.** A project's judge as code over named SQL inputs, returning findings in the
   check finding format: for a rule SQL says badly (a worklist, a fixed point over names), with no
   copy of the judge left in the project's scripts. It lets a project delete its data-flow guards
   whose judge is a worklist. Per-file map documents are built here, and only if the proving reduce
   needs them.

### The check language: rules a project can move out of its own scripts

`vat resources check` and `vat resources query` judge a repository with SQL over stored rows. A
project moving its own guard scripts into checks finds rules that the rows could answer but the
language cannot yet say. Goal: every rule whose inputs are committed JSON, YAML or file listings is
expressible as a check, with no second copy of the rule left in the project. Each item below names
the kind of rule it unblocks.

10. **Regular-expression extraction.** `regexp(pattern, text[, flags])` and the `REGEXP` operator
   ship (see [`vat resources query`](../../packages/cli/docs/resources.md)); they say whether a
   pattern matches, not what it matched. What remains is every match with its capture groups, for
   rules that pull names out of free text: script and file names in CI workflow `run:` strings and
   in `package.json` script bodies, followed from script to script to a fixed point by a recursive
   CTE. The rows are already there: a multi-line `run:` value is held whole, one value per
   `/jobs/<id>/steps/<n>/run` pointer. One difference from a raw-text scan is deliberate: a text
   scan also counts a name inside a YAML comment, and rows hold no comments.
   - **Today:** many such rules can already be written when the candidates are a finite set the
     rows hold: join each candidate (a path `resource_realizations` lists, a script key
     `data__values` holds) to the text, test it with the shipped `regexp()`, and recurse with a
     CTE. What cannot be written is a rule whose names are not already rows.
   - **What the engine allows:** VAT's SQLite is `node:sqlite` (`DatabaseSync`), which registers
     scalar functions (`function()`) and aggregates (`aggregate()`) but no table-valued functions.
     A native extension would need `loadExtension`, and VAT ships no native binaries.
   - **Design:** a scalar `regexp_matches(text, pattern[, flags])` that returns a JSON array of
     matches with their capture groups, expanded into rows by the built-in `json_each()`:
     `FROM data__values v, json_each(regexp_matches(v.value, '...'))`.
   - **Risk, and the open choice:** the hazard is the one the shipped `regexp()` already carries.
     JavaScript's `RegExp` backtracks and a synchronous SQL function cannot be interrupted, so a
     catastrophic pattern runs until the run's own budget stops it: `vat resources check` at its
     default budget, `vat resources query` only under `--budget` (the bounds are in
     [`vat resources check`](../../packages/cli/docs/resources.md#vat-resources-check-path)).
     Extraction widens the exposure, since it scans the whole text where a test stops at the first
     match. Either keep that bound as the answer, vet each pattern with the repository's ReDoS
     rule (`security/detect-unsafe-regex`), or match with V8's linear-time engine, which exists
     only behind the `--enable-experimental-regexp-engine` flag and the `l` regexp flag, so never
     in a default run. Vetting alone is weaker: a rewrite can satisfy that rule while staying
     quadratic, which is why VAT's own hardened patterns are pinned by a growth-ratio test rather
     than by the linter.

   What would bring it forward: the first rule that reads CI or script text for names the rows do
   not already list.
11. **Content digests.** `sha256()` ships. Two digests remain:
   - A canonical-content digest per JSON or YAML node or subtree (keys sorted, in the style of
     RFC 8785, ideally with named keys excluded), for rules that pin a schema's shape by digest. A
     recursive CTE cannot rebuild a sorted subtree from pre-order rows, so this cannot be written
     in SQL today.
   - The SHA-256 of a file's raw bytes as a documented column. `blob` is not one: a tracked file's
     `blob` is its git object ID, which hashes git's object header with the bytes, and only a file
     read from disk is keyed by the SHA-256 of its bytes
     ([`vat resources query`](../../packages/cli/docs/resources.md) says not to parse a digest out
     of it). `sha256()` hashes a value, not the file it came from.

   What would bring it forward: a rule that compares committed digests against content.
12. **Excusing one empty include glob.** A check already asserts its own input (`examined` over
    `data__routes`, failing as `RESOURCE_CHECK_EXAMINED_NOTHING`), and an include glob that routes
    nothing is a `DATA_INCLUDE_GLOB_INERT` warning. What remains is the reach of the excuse: the
    data extractor's `allowEmpty` covers the whole block, and a severity override covers the whole
    code, so a project that lets a fixture tree omit one file also silences a mistyped glob or one
    whose file moved. `allowEmpty` per glob would excuse that one glob alone. What would bring it
    forward: a project that needs a deliberately empty glob beside globs it wants watched.
13. **Materialized computed relations.** A plain `WITH` term that reads a computed relation
    (`data__values`, or the join of realizations to resources) can be evaluated again at each
    reference; the `AS MATERIALIZED` workaround is documented, with its measurement, in
    [`vat resources query`](../../packages/cli/docs/resources.md). What remains is the engine half:
    evaluate each computed relation once per statement, so a check needs no workaround. What would
    bring it forward: a second slow check.
14. **Reading the base tree.** Shrink-only ratchet rules ask whether a count grew against the
    merge base, so they need a committed file as it stands in the base commit. Today that half of
    such a rule cannot move into a check and stays in the project. What would bring it forward: a
    design for which base a run reads (the merge base of the current branch, or a named ref) and how
    a base-tree read enters the store key.

## Later

- **Nested repositories (git submodules).** A general design exists: every mode `160000` entry
  with a git directory gets its own snapshot, LFS pass and reader, and joins the store key as a
  digest of each repository's tree key. Until then a submodule's contents are walked from disk
  and are not in the store key, so an uncommitted edit inside one is served stale (a
  [known defect](../contributing/known-defects.md#an-uncommitted-edit-inside-a-submodule-is-served-stale)).
  What would bring it forward: a VAT user whose repository has submodules.
- **Data rows of a changed file as it was at the merge base.** Data rows hold each file as the working
  tree has it, so a check that asks what a change removed or lowered cannot name the earlier value. It
  is the smaller half of reading the base tree (item 14): the `data__*` rows of the files that changed
  since the merge base, and no other relation. Low priority: six guards could use it, and none of them
  is slow. What would bring it forward: item 14's design for which base a run reads, or a slow guard
  among them.
- **The resolved path of each imported instruction file.** `harness_blob_imports` holds each `@`
  import's authored text, target and line, never the file it leads to, so a check that follows imports
  resolves the target itself in SQL. The path depends on where the importing file is, and that relation is
  keyed by content, so it belongs in a relation keyed by path. It comes below the merge-base rows, and may
  add at most 0.5 s to a warm run. What would bring it forward: a check that needs the path and cannot
  state the rule in SQL.
- **Speed-ups with diminishing returns.** Measured once the warm edit loop is done, each worth a
  fraction of a second per run:
  - an integer surrogate key for extent rows;
  - decoding only the blob tables a run declares;
  - an incremental Claude rules scope;
  - one `git status --porcelain=v2` walk instead of several.

  The long-run direction behind them is to query stored rows in place instead of hydrating them
  (the no-copy item below).
  What would bring them forward: a lab measurement where one of them dominates a warm run.
- **A routing edit that re-derives only what it changed.** Editing one `include` line of the data
  extractor config re-derives the whole population on the next run, a cold run where a store hit
  was expected. Reusing stored per-file rows on a miss (item 1) is the likely base for it. What would bring it forward: projects that edit routing often enough
  for the cold run to be felt.
- **Evaluating checks in parallel.** Checks run one after another, and stay simple until a
  measurement shows check evaluation, not population, dominates a run. What would bring it forward:
  that measurement.
- **SQL over stored rows with no copy.** Views over the attached store, filtered to the tree's keys,
  in place of copying each named table into the run database. It would also cut the warm copy
  floor, and with it the per-run cost of copying whole map tables, which scales with the
  repository. What would bring it forward: a lab record where the copy dominates a warm run.
- **A stage graph.** Its two-level case, a map parameter resolved from a relation no adopter
  map produces, is part of the map contract (item 8). What remains: maps, then derived relations, then
  reduces, where a derived relation's input set comes from a map (for example, which configs a build compiles, read off a map over build
  files rather than a config list). What would bring it forward: a second case after
  `resources.typescript.configs`, the declared tsconfig list.
- **A map parameter from the built-in `ts__*` rows.** In the map contract (item 8), a
  relation-sourced parameter comes only from a relation that needs no parse of a file of any kind
  the map consumes; data-instance relations (`data__*`, and `workspace_*` and `tsconfig_*` derived
  from them) count as parsing every data kind (`json`, `jsonc`, `jsonl`, `yaml`, `ini`, `yarnrc`). A `ts__*` source needs every TypeScript file's built-in rows before a map of a TypeScript kind runs, so within the one per-file
  job a file would be parsed twice, which the one-parse rule forbids, or every tree would be held
  across the pass at a memory cost no one has bounded. What would bring it forward: a guard whose
  vocabulary only `ts__*` rows hold, and a measured bound on holding the trees.
- **Keying stored resolution on the `package.json` fields it reads.** A stored reduce records a
  `package.json` read by the whole text served to TypeScript, so an edit to a field resolution never
  reads (a script, a version) recomputes every subject that read the file; that was most of the
  over-invalidation the adopter prototype measured
  ([evidence](./fact-extractors.md#evidence-stored-resolution-on-an-adopter-monorepo)). Keying on a
  projection of the fields resolution reads cuts it, but the field list must be derived from the
  vendored TypeScript, never kept by hand, and TypeScript reaches some fields through aliased or
  computed access. What would bring it forward: a derivation of that list shown red on a field it
  misses (an aliased and a computed access included), and a lab record where `package.json` edits
  dominate the recomputed subjects.
- **Parse levels.** A plain and a verbose parse of one kind, the level in the row-set key, a richer
  level serving a plainer demand, raising it re-parsing each file once. What would bring it forward:
  a built-in fact that is expensive to extract on every parse.
- **A process fence for maps.** A map run in a child process under Node's permission model, reads
  allowed only of its own code. What would bring it forward: VAT loading maps the project did not
  write.
- **A profile of a slow statement.** `vat resources check --profile` and `vat resources query
  --profile`: today `EXPLAIN QUERY PLAN` is refused (`USAGE_INVALID`), and no per-CTE time or
  function-call count exists, so a check that is slow cannot be diagnosed from VAT. What would bring
  it forward: a check an adopter cannot make fast from the authoring guidance alone.
- **A `parent` pointer column on `data__values`.** A lookup of a node's children is a `GLOB` plus a
  depth test today; with the parent's pointer as a column it is an indexed equality. What would
  bring it forward: a lab record where a children lookup dominates a check.
- **This repository's built-output check as a map and a reduce.** The check that every test reading a
  workspace package's `dist/` has a turbo edge
  ([`built-output-scan.ts`](../../packages/dev-tools/src/built-output-scan.ts)) parses every test
  file itself, some of them twice, and follows each path across files over live syntax trees. The `ts__*`
  rows already hold the imports and exports it needs; the paths a file builds and the calls that
  feed them would be a map of this repository's own (item 8), never a built-in every project pays
  for. The simpler form comes first in the choice: tests reach built output only through shared
  helpers, a lint rule refuses a hand-built `dist/` path, and the import rows alone answer the
  check. What would bring it forward: the I/O migration being finished.
- **A layout fact for generated files.** A check over rows compares values, never bytes, so a
  rule that a generated file is current byte for byte (this repository's generated tsconfig
  references: line endings, the final newline, whitespace, strict JSON) cannot become a check,
  and its port stays a TypeScript gate. Either layout moves to a formatter gate and the port
  compares values over `data__values`, or a layout fact (a canonical
  serialization digest, never the file's bytes) becomes a column. The raw-bytes digest of item 11
  is one form such a column could take. The half that asks whether every workspace package is referenced is
  expressible today over `workspace_packages` and `tsconfig_closure`. What would bring it
  forward: a ruling on which of the two, or a second generated-file rule.

## Declined, with what would reopen it

- **A per-tsconfig TypeScript program for facts.** Facts come from per-file syntax so each file's
  rows depend only on that file, and a checker's answer depends on build output that is not git
  content. Reopens if a needed fact cannot be derived without the checker.
- **Storing raw file text.** No adopter map stores a file's text or lines, so a rule cannot regex a
  file VAT has not turned into facts; it needs a map, which emits match rows. Reopens only with a
  kind-specific index (a lockfile, a Dockerfile) that stores derived facts, never the text.
- **A "committed artifact equals generator output" primitive.** Render-and-compare rules (a
  committed file that a project script derives from other files) stay in the project. Porting the
  generator into SQL is a second implementation of it, and the two drift. Reopens if VAT can run a
  project's own generator as a declared step and compare its output, without restating the
  generator.
