# Resource Projection

**Status markers used throughout:** ✅ shipped — 🔷 proposed, not yet built — 🎯 **Target, per
[fact-extractors.md](./fact-extractors.md)**: decided, not yet built.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md): the projection becomes a fact store.**
Its invariants, settled decisions and enforcers are the ones in [Fact Extractors](./fact-extractors.md),
and every hazard it enforces or accepts is a row in the
[hazard register](./fact-extractors-hazard-register.md); this document does not restate them. Each
section below keeps its description of what ships today and carries a 🎯 note for the target beside
it. Where a 🎯 note and the shipped description differ, the shipped description is what the code does
and the 🎯 note is what the change building it makes true; that change rewrites the section and drops
the note. Two things do not change: a key covers every input its cached value depends on — the target
generalises that rule from the content key to every stored artifact — and `check`'s whole-run
supervision, which `query` shares under `--budget` (opt-in there; without it a query runs in one
process, unbounded, and Ctrl-C ends it).

## 1. Overview

[Resource Scanning and Object Caching](./resource-scanning-and-caching.md) covers how VAT discovers
what bytes exist and reads them cheaply and correctly. This document covers what gets built from those
bytes: the published, queryable schema every resource-scanning verb produces or consumes, and the
caching that applies to *it* — a different layer from the object-level cache, with a different
lane-awareness story.

This is the durable home for the design shipped in stages 1b and 2 (the pipeline restructure and the
content-addressed parse cache), and the reference point for stage 3 — projection publication and
export, schema documented and versioned, no query engine required — as that work starts.

**The load-bearing decision underneath every table below: facts are rows, not columns.**
Dispositions, tags, problems and relationships are all many-to-many. Adding a zone kind, a tag, a
quality code, or an edge-resolution state is adding rows, never migrating the schema. Extensibility
lives in the vocabularies, which stay open; the table shapes are few and are meant to stay stable.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md): what the store holds.** Two kinds of
fact. **Per-file facts** are row sets, one per file content and what read it, each
identified by its [row-set identity](./fact-extractors.md#row-set-identity) in the `row_set_keys` ledger and shared by every path, tree and
repository holding those bytes (the `data` and `ts` instances' row sets are built: see
[the row-set tier](#the-row-set-tier-shipped-for-the-data-and-ts-instances) in section 7). **Extent facts**
say where content lives in one tree, including which instances read each path. **Per-run relations**
(resolve outputs and core producers) are computed per run or read from a memo.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md#the-shape-map-and-reduce): a map and a
reduce.** Per-file facts are map output (the extractor instances are maps VAT ships, and an adopter names
[maps of its own](./fact-extractors.md#the-shape-map-and-reduce)), and every check, query and resolve step is a reduce over them. The tsconfig and TypeScript
resolve steps below are **stored reduces**: their output stored per demanded config under the calls the computation made,
each recorded with its answer, re-validated against the tree on a warm run, and recomputed only for the subjects whose calls changed
(measured in the [evidence](./fact-extractors.md#evidence-stored-resolution-on-an-adopter-monorepo)).

## 2. What's shipped today, vs. the proposed blob-keyed schema

**The stage-2 parse cache's actual output shape today (✅ shipped) is not the table set below** — it's
narrower and purpose-built: `ParseFacts` (`packages/resources/src/parse-cache.ts:161-177`) —
`{links, headings, estimatedTokenCount, anchors?, parseErrors?, unresolvedReferences?,
frontmatterSource?, frontmatterError?}`, keyed by content key — **`<parserKind>.<keyKind>.<hex>`**,
a `sha256` key's hex the plain SHA-256 of the raw bytes and the parser kind an unhashed qualifier in the key
text (`content-key.ts:40-62` documents that identical empty bytes key differently under two parser kinds,
so the key is not a bare content hash). The content key itself **is shipped and load-bearing
today** (`computeContentKey`, `content-key.ts:316`; consumed by `readContentWithKey`, `:457`, the
entry point for the whole stage-2 cache) — only *exposing it as a projection column* is proposed.
Two other details that matter and that the proposed schema below deliberately does *not* preserve:
**`content` itself is never stored** (`parse-cache.ts:41`) — the confidentiality argument in §5
depends on this — and frontmatter is kept as YAML **source**, never JSON. A companion shape used for
correctness testing, `packages/cli/src/pipeline-oracles/types.ts` (`ParseFactRow`, `EnumerationRow`,
`ConditionFact`), exists as a test oracle, not as a queryable projection.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md) (I2a): the content key is the bytes
alone.** The parser kind has left the preimage: a `sha256` key's hex is the plain SHA-256 of the
bytes. It still qualifies the key text, so `CONTENT_KEY_PATTERN` stays the one pattern every consumer
shares and a routing change still moves the key. What remains of the target: the parse cache and its
`ParseFacts` tenant retire, and the store becomes the one persistent tier for per-file facts. The
per-format tables are renamed per instance (`<instance>__<table>`), a `Breaking` query-surface change.
Today the key is `<parserKind>.<keyKind>.<hex>`, as described above. The parser kind is `markdown`,
`html`, `none`, or `withheld` for a file on the credentials list, so its text under another name is another blob. `ResourceMetadata.contentKey` is
that key, and `getDuplicates` / `getResourcesByContentKey` group by the whole key text, so identical
bytes under different parsers, or under two key kinds, are distinct. When the kind leaves the key text
those two flip back to grouping by parser kind, which is a `Breaking` change the PR that lands the
target must list.

**The table sets in §2 and §3 below are the proposed (🔷), unbuilt blob-keyed schema** — carried
over from the (retired, uncommitted) design spec as the target shape for stage 3 ("projection
publication and export") to build toward, not a description of what exists in code today. (The prose
*around* those tables still correctly describes shipped reality where it says so — e.g. the content key on `ResourceMetadata`,
collections, and `routable` below are each partly or fully real; only the tables themselves, and any
column introduced by them, are proposed.) The tables are keyed on content, not path: the same bytes
anywhere in the corpus — same file at two paths, same file at two points in history, same file
across two adopters — would produce one row, computed once, reused everywhere.

**Update, stage 3 in progress:** the table *shapes* below are now ✅ shipped as Zod schemas with
generated JSON Schema — `packages/resources/src/schemas/projection-blobs.ts` and
`projection-resources.ts`. There is deliberately **no** contract-version constant: the hand-bumped
`PROJECTION_SCHEMA_VERSION` is removed, and the stored projection's directory carries a derived
digest of the row schemas' shape instead (`projectionShapeDigest()` in `projection/store.ts`), over
every stored relation (`storedRelationSpecs()`: the projection tables and the row-set tables, each
with its column kinds, a `scalar` column's companions included). The
digest also covers the store's bookkeeping tables (`extents`, `blob_keys`, `row_set_instances`, `row_set_keys` and the rest) and
the layout each tier's rows are stored in (`STORED_ROW_LAYOUTS`), declared as data in
`projection/store-bookkeeping.ts` and built into SQL from that declaration, so a change to either
moves the store to a new directory too.

**Population is ✅ real for the shipped tables.** `populate()` derives rows from `ParseFacts`
and `ResourceRegistry` at runtime. What remains 🔷 proposed is the REMAINDER described below:
columns the parser does not yet carry, and the zone modeling several tables depend on.

✅ **Querying, shipped.** Each run hydrates a fresh in-memory database with only the projection
tables its statements name, copied from the run's own populated rows in canonical order
(`compareRows`), so a statement without `ORDER BY` answers alike warm and cold. On a store hit,
`blob_references` alone is copied inside SQLite from the store, attached read-only, for exactly the
content keys the hit admitted and in primary-key order (equal to `compareRows`); the in-process
projection holds only its AST reference forms (`QueryProjection.astReferences`), so the lexical rows
are never decoded. The `data__*` and `ts__*` row-set tables a statement names are copied the same way, for the
run's routed pairs ([the row-set tier](#the-row-set-tier-shipped-for-the-data-and-ts-instances), section 7). The store is detached before any statement runs, so nothing is attached while one
runs, and no other repository's rows reach the run database. A relation the run
did not hydrate does not exist there, so a statement reaching it refuses instead of reading it empty
(I1), and `EXPLAIN` at prepare refuses schema introspection, so a statement cannot observe which
relations a run holds. In a run holding more than one root, a relation with a root-relative path
column and no `root` column is withheld until relations carry `root`.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md): provenance.** Rows restricted to the
bound tree's extent and hydrated from the store itself, attached read-only and detached before any
statement runs; every report says what it was bound to (I1).

⚠️ `edges` was listed among the tables with a partial source and does **not** belong: it has **zero
producers as a MATERIALISED TABLE**, and `edge_resolutions` alongside it. ⚠️ **They are not
unimplemented.** `resolveEdges()` COMPUTES both per lens, and `vat resources query` /
`vat resources check` expose them as derived relations beside `lens_contexts`,
`claude_context_chains`, `claude_context_loads` and `changed_files` — nothing *stores*
them, something *evaluates* them, and a lens is evaluated only when a statement the run runs names one
of its relations (see [zones.md §5](zones.md#5-references-and-edges)
and §9 item 3). Several columns (e.g. `wordCount`, `proseCodeUnits`, `codeBlockCodeUnits`, `sectionCount`,
`slugOccurrence`, `column`, `inCodeSpan`, `inFence`) require new parser output that `ParseFacts`
does not yet carry; `resource_realizations`, `resource_zones` beyond a single default "tree" zone, and
zone-sourced `resource_tags` additionally depend on zone modeling (skill/plugin/marketplace
boundaries) that does not exist anywhere in the codebase yet — a separate, larger integration into
`agent-skills`/`claude-marketplace`, not a natural extension of schema definition.

| table (🔷 proposed) | contents |
|---|---|
| `blobs` | content key, bytes, decode provenance (`encoding`, `encodingSource`, `replacementCharacters`), token estimate, frontmatter (JSON, the SQL surface), `frontmatterValue` (the exact frontmatter-codec encoding the fact reader decodes), `frontmatterError` (YAML that does not parse), `frontmatterNotAMapping`, `anchors` (JSON), word count, prose vs. code-block size counts (UTF-16 code units), link/heading/section counts, `findingCount` (the finding rows the parse filed in `blob_conditions`) |
| `blob_references` | ordinal, raw ref, text, line, column, `startOffset`/`endOffset` (UTF-16 code units; line and each offset null where the parser supplied none, never a dropped row), `astIndex` (the link's index in the parser's own order; null for a lexer row), syntactic form, lexical features (extension, leading `@`, slash count, variable-expansion syntax, in-code-span, in-fence) |
| `blob_sections` | ordinal, depth, title, slug, slug occurrence, parent, line span, bytes (UTF-8), tokens (span, bytes and tokens null for a heading with no line, never a dropped row) |
| `blob_conditions` | `(blob, code, ordinal, severity, message, line)` — parse-time oddities; `ordinal` numbers each code's rows in the order the parse reported them, so two identical findings on one line are two rows |
| `harness_blob_facts` | `(blob, harness)`, the bytes and tokens the harness INJECTS for it as a memory file (`injectedBytes`, `injectedTokens`), the `paths:` globs it scopes the file by (`paths`, JSON, read the harness's way) — derived lazily, only for blobs the harness reaches ([zones.md](zones.md#harness_blob_facts-and-harness_blob_imports--a-harnesss-content-rules-derived-on-reach)) |
| `harness_blob_imports` | `(blob, harness, ordinal)`, raw ref, target, line — the `@` imports the named harness's own extractor reads ([zones.md](zones.md#harness_blob_facts-and-harness_blob_imports--a-harnesss-content-rules-derived-on-reach)) |
| `skill_text_facts` | `blob`, `lineCount`, `h1`, `frontmatterFence`, `matchCount`, `held` — the skill-text core's per-document facts for a markdown blob, computed by the markdown parse over the text the skills lane scans; exactly one row per markdown blob, none for any other. `frontmatterFence` (`none`, `unclosed`, `closed`) is where the skill frontmatter fence rule finds the fences: with the blob's frontmatter verdict it is how a skills lane words a frontmatter refusal without reading the file. `held` is false for a record past `SKILL_TEXT_HELD_LIMITS` (16,384 matches or 4 MiB): it has no match rows, the reader answers no record, and the skills lane scans that file from its text, counted as `skillText.storeMiss` |
| `skill_text_matches` | `(blob, ordinal)`, `family`, `patternId`, `line`, `matchText`, `loneSurrogates` — each thing a skills-phase detector family matched, in emission order. `matchText` is stored well-formed; `loneSurrogates` (JSON `[index, codeUnit]` pairs, or null) records each lone surrogate the match held, and the reader restores it exactly. The fact reader refuses a held blob whose rows do not add up to `matchCount` |

**The proposed schema would store frontmatter as a JSON column, not DuckDB's `VARIANT`.** (Measured
against `@duckdb/duckdb-wasm` v1.5.4, 2026-08 — a claim about another vendor's product, worth
re-checking on a future DuckDB upgrade rather than trusted indefinitely. ⚠️ It was measured on the
**wasm** build, and a later correction established that wasm was the wrong build to spike at all —
see *Why not a columnar engine* at the end of this section. VARIANT's accessor surface is a SQL-level
property and so is unlikely to differ on `@duckdb/node-api`, but it has not been re-measured there.)
VARIANT's accessor surface is narrower than its storage and carries sharp edges: extraction requires
a constant key (a key census can't be expressed at all), `variant_keys()` doesn't exist, `len()`
throws on one row shape and silently returns `NULL` on another, a raw cast is a struct literal
rather than JSON, and key order doesn't survive a Parquet round-trip. At VAT's corpus scale,
`json_extract` is fast enough and portable, so JSON wins on all of those without giving up query
capability. (Note this is a deliberate divergence from the shipped parse cache's YAML-source choice
above — a projection query surface and a cache round-trip are different decisions with different
constraints; see §5.)

**The proposed `blob_conditions` table would carry an escape hatch:** when there is no enum yet,
`code = 'PARSE_ODDITY'` with free text, promoted to a real code once the base rate justifies it. Today,
`ParseFacts.parseErrors`/`frontmatterError`/`unresolvedReferences` carry the equivalent information as
fields on the shipped cache entry rather than as a separate row shape.

### Why not a columnar engine — and why the published half of that spike is the wrong build

The projection ships on SQLite (`packages/projection-sqlite`, on by default). DuckDB was spiked in 2026-08
and not adopted. The spike is recorded here for one reason: it ran against `@duckdb/duckdb-wasm`
v1.5.4, and a **2026-08-17 correction established that wasm was the wrong build to spike**. Without
both halves written down, the next person to revisit a columnar engine re-runs a spike whose answer
is already known, from a starting point that has already been refuted.

Measured on `@duckdb/duckdb-wasm` v1.5.4 (2026-08):

- cold start **1,393 ms on node against 4,635 ms under bun**;
- **149 MB installed** for **44.7 MiB actually needed**;
- a **3.9 MiB extension sidecar** — `json` *and* `parquet` are both network downloads — which has to
  be warmed at build time and seeded again at runtime;
- ⚠️ **a cache miss on `LOAD parquet` hangs rather than erroring.** It is synchronous on the blocking
  build, so no JS timer can interrupt it: any path that could miss needs a killable child process and
  an external `SIGKILL`, and **there is no Windows answer** to that;
- fixed-size `FLOAT[N]` **does not survive a Parquet round-trip** — it returns as `FLOAT[]` and
  `array_cosine_similarity` stops binding.

⛔ **The correction (2026-08-17): every one of those caveats is wasm-only.** `@duckdb/node-api`
statically links parquet, so there are zero `LOAD`/`INSTALL` statements on that path — and the hang,
the sidecar, the `SIGKILL` requirement and the bun-vs-node cold-start gap all evaporate with them.

⚠️ **Exactly one caveat survives, and it is an open question rather than a refutation: 108 MB for one
platform binding.** That is not the same decision in both directions — 108 MB in a private
application is a cost the owner absorbs, while 108 MB in a *published* toolkit is a cost every
adopter absorbs on install, once per platform. The obvious mitigation, `optionalDependencies`
gating, is a pattern this repo has separately found unreliable: optional dependencies are installed
by default rather than skipped, so the gate does not hold and the bytes reach adopters anyway.

## 3. Path-dependent tables (🔷 proposed) — rebuilt by joining, cheap, disposable

Most of the tables in this section are 🔷 proposed, continuing the schema from §2 — with two
exceptions, because saying "none" here contradicts §2. `roots`, `resources`, `resource_realizations`,
`resource_tags` and `claude_rule_patterns` ship as real `PROJECTION_TABLES` entries and are populated
at runtime; `edges` and `edge_resolutions` exist as **derived relations** (`DERIVED_TABLES`),
computed per lens by `resolveEdges()` and never materialised, as do `claude_context_chains` and
`claude_context_loads`, computed by the claude-context lens, and `changed_files` — the files under
the root that differ from the merge base of `--base <ref>` and HEAD, computed by the changed-files
lens from git rather than the projection, the one lens that can refuse ([zones.md](zones.md)), and
`git_content`, described below. They
carry everything that depends on *where* content lives, not what it is, and are designed to be cheap
to rebuild by joining against the blob-keyed tables above, so they'd carry no durability promise of
their own.

| table (🔷 proposed) | contents |
|---|---|
| `roots` | a **table**, not an implicit singleton — federating sibling corpora stays additive. `path` is the root's real path, which `id` is a digest of; a report names the path the user typed |
| `resources` | root-relative path, `path_lower` + `basename_lower` (case-insensitivity as columns, not function calls), nullable content key, dir, depth, ext, mtime, VAT id, `origin`, `observed` (false for declared-but-unwritten nodes), `from_enumeration` (false for nodes discovered during parse and filled in afterward), plus the node attributes `exists` / `is_directory` / `gitignored` / `is_symlink` / `symlink_resolves` |
| `resource_realizations` | `(resource_id, zone_id, path)` — one resource id can have many paths (e.g. a source registry and a build-output registry sharing node identity) |
| `resource_zones` | `(resource_id, zone_kind, zone_id, role)`; `zone_kind ∈ {skill, plugin, marketplace, collection, package, tree}`; tree `role ∈ {source, dist, vendored}` |
| `resource_tags` | `(resource_id, tag, value, source)`; `source ∈ {filename, config, frontmatter, zone, harness-convention}` |
| `claude_rule_patterns` (✅ shipped) | `(resource_id, ordinal)` — one row per `paths:` glob of one `.claude/rules` file, with `pattern`, `literal_prefix`, `witness_path` and `status ∈ {matched, inert, unevaluated, gitignored}`. Keyed on the rules file's IDENTITY, not on an extent, and carrying no context column, for the reason [zones.md §4](zones.md#the-claude_rule_patterns-table--four-statuses-one-witness) gives |
| `edges` + `edge_resolutions` | ⚠️ **This row previously described `edges` as carrying `dst_resource` / `dst_anchor` directly. That shape is wrong and the shipped schema rejects it** — a scalar destination cannot hold a many-candidate resolution, and choosing one winner *is* the last-write-wins defect per-lens resolution exists to remove. The destination lives on a separate `edge_resolutions` table, one row per candidate. See [zones.md §5](zones.md#5-references-and-edges), which is authoritative for this model; `packages/resources/src/schemas/projection-edges.ts` is the shipped shape. Resolution is per **resolution context**, not per zone id. |

**Git-derived relations.** `changed_files` and `git_content` are computed from git, per run, never
stored. `git_content` (`root`, `repository`, `path`) is git's own content under each root: tracked
files present in the worktree plus untracked files no ignore rule covers, a symlink as one listed
name. It is not a second listing. The git crawl and `git_content` share one membership function,
`gitContentMembers(snapshot, absent, root)` in `crawl-source.ts`: entries under the analysis root,
admitted by `NEVER_CONTENT_GLOBS`, minus skip-worktree entries absent from disk, gitlinks set apart
as submodules. The crawl keeps its own extent rules on the result (a symlink is declined and
recorded, a submodule descended); `git_content` is its files plus its symlinks, read from the run's
one memoized snapshot, so on the git crawl source it spends no `git.snapshots` of its own (with the
filesystem crawl source forced it takes that snapshot itself). The same predicate settles the
crawl's refusal of a directory git cannot list, so every directory that can hold a member refuses
when unlistable. A run served its extent from the store never enumerates, so a run that names
`git_content`, a `tsconfig_*` relation or a resolved import graph relation runs the crawl's listability check once
(`GitCrawlSource.assertListable`, counted `git.listings`). With no git answer, `git_content` fails
with the snapshot's own coded error. `repository` is `''` for the repository the root is in.

**`roots` is a table, so `path` alone is never an identifier.** Any SQL check's column contract must
return a root (or a resource id), never a bare `path`, or a federated corpus with two roots sharing a
relative path becomes ambiguous.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md) (I4): path-dependent tables gain the
routing record,** the store's only routing fact. Which instances read a path is an extent fact and
never enters a row set's key; the variant is a key column; `mime` enters only through those
two. Routability is a traversal rule, owned by [fact-extractors.md](./fact-extractors.md#settled-decisions);
`routable` below describes how it is enforced today.

**`checksum` is gone; `ResourceMetadata.contentKey` is the content key.** The registry used to carry two
identities for one file: `checksum`, a SHA-256 of the *decoded* UTF-8 string (invalid UTF-8 collapses to
`U+FFFD`, so distinct byte sequences could share one), and the byte-domain content key (`<parserKind>.<keyKind>.<hex>`)
the parse cache and the store file facts under. Only the content key remains. It is `ResourceMetadata.contentKey`,
it is what `vat resources scan --verbose` prints per file, and `getResourcesByContentKey`,
`getUniqueByContentKey` and `getDuplicates` key on it. Because the key text includes the parser kind and the key
kind, identical bytes routed to different parsers are not duplicates, and a group is always one key kind. Consumers that compared checksums (the
RAG indexer's changed-since-crawl refusal, the lab population facet) compare content keys; the indexer reads each
file through the run's content cache, the same read that keyed and parsed it.

### Agentic conventions — native modeling (✅ shipped, stage 4)

The agent-instruction surface is ordinary `resource_tags` rows rather than a bolt-on concept. The
organizing axis: files whose selection logic exists (conditionally-loaded, indexed by a description
or glob the harness reads without opening the body) carry a `loading` tag with values `always` /
`selected`. `CLAUDE.md` and `CLAUDE.local.md` are `always` — their location *is* the loading
mechanism, since ancestors load at launch and subdirectory ones load on demand. `SKILL.md`,
subagents and commands are `selected`: their index entry is unconditional, their body is not.

⛔ **`loading` answers one question — what does turn zero cost — and only two classes can answer
it from a path.** An earlier draft had a third, `referenced`, holding two unrelated things:

- **Harness configuration** (`settings.json`, `.mcp.json`, `plugin.json`, `marketplace.json`) —
  the *client* parses these; their bytes never reach a context window under any traversal. Summing
  their `tokenEstimate` would be wrong in both directions at once: counting JSON the model cannot
  read, while missing the several thousand tokens of tool schemas an `.mcp.json` injects into the
  system prompt. That indirect cost is real, is a different quantity needing a different estimator,
  and is not `loading`.
- **`README.md`** — "nothing until traversed" is equally true of every `.ts` file in the tree, so
  as a class it partitioned nothing. And a README *can* be always-loaded, via an `@README` import:
  VAT's own worst location, `docs/architecture`, is 253 tokens of `CLAUDE.md` and **4,009 tokens of
  imported README**. Its class is therefore graph-dependent, exactly like `AGENTS.md`.

So three conventions decline the question for one coherent reason — `rules-file` because
frontmatter decides, `agents-md` and `readme` because the import graph decides — and `referenced`
returns only when a closure contributor can produce it. `resource_tags.value` is a plain nullable
string, so that costs no schema change.

⚠️ **Two entries the earlier draft got wrong, both corrected against vendor documentation rather
than against taste** (`packages/resources/src/projection/agentic-tags.ts` carries the
`@vendor-claim` and the citations):

- **`.claude/rules/*` are not uniformly `selected`.** A rule *without* `paths:` frontmatter loads
  unconditionally, at the same priority as `.claude/CLAUDE.md`. The 53/53-carry-`paths:`
  measurement that motivated `selected` is a **base rate, not a rule**, so the tag ships with no
  `loading` value at all until something reads frontmatter.

  ⚠️ **Two consequences, and the second is a correction the launch-charge accounting now
  implements.** First, VAT's own `claude-rules` collection *requires* `paths:` — deliberately
  stricter than the vendor, because an unscoped rule is charged to every session whether or not the
  work touches what it guards, and that cost is precisely what `launchCharge` exists to surface.
  Second, the design's
  instruction to **exclude rules files from the always-loaded chain sum is right only for rules the
  harness actually scopes by their patterns**. A rule that omits `paths:` *is* always-loaded, and
  excluding it under-reports exactly the file whose cost is worst — the same direction of error the
  `loading` rank rule exists to prevent. The test is `declaresPaths`, not the presence of the key:
  a `paths:` that normalises to nothing, or to `**` alone, leaves the rule always-loaded in the
  harness too ([evidence](../external/claude-code-rules-paths-behaviour.md)). Scoped → `selected`
  (excluded), otherwise → `always` (charged).

  ⭐ **The magnitude, so nobody "simplifies" the rule back to a class-wide answer.** The same
  refusal to read frontmatter fails in the other direction too, and that direction has a measured
  size: charging every `.claude/rules/*` file as always-loaded **overstated one measured corpus by
  29,715 tokens — a 3× error on the very metric this check exists to report** (2026-08, the only
  corpus then carrying rules files at scale, where **all 53 of them carried `paths:`**). That
  53/53 is a base rate and not a rule — which is exactly why `loading` must be computed per file
  from frontmatter rather than assumed for the class. Neither wholesale answer is close: one
  under-reports the worst file, the other triples the number. Without the figure a reader cannot
  tell whether this correction was cosmetic or dominant, and a future edit that flattens it back to
  "rules files are `always`" has nothing to argue against.

  ⭐ **This passage shipped BEFORE the code obeyed it, and that gap was a real defect.** The
  launch-charge predicate (then `alwaysLoadedBudget`'s `qualifies()`, now `admissionLoadsAtLaunch` in
  `claude-context-launch-charge.ts`) excluded every rule admission, so the two readings of the same
  directory disagreed — the query lane classed an unscoped root rule `always`, the now-removed
  `vat claude budget` check dropped it, and a repo whose root rules omit `paths:` was told *"Every
  instruction chain checked is within budget."* Unreachable from VAT's own tree, where all rules
  carry `paths:`, which is why nothing went red for it. `admissionLoadsAtLaunch` now admits
  `root-rule` and only `root-rule`; the path-scoped kinds stay excluded, for the reason above.
- **`AGENTS.md` is not `always`.** Claude Code reads `CLAUDE.md`, not `AGENTS.md`; the latter is
  charged only where a `CLAUDE.md` imports it. Its class is a property of the import graph, so it
  too ships with no `loading` value.

`.claude/rules/`, `.claude/agents/` and `.claude/commands/` are all discovered **recursively**, and
a plugin's components live at `<plugin>/agents/` rather than under `.claude/` — anchored to a
directory holding `.claude-plugin/plugin.json`, because a bare "directory named `commands`" rule
false-positives on every CLI in this monorepo.

Extensible tagging is designed as a generalization of collections (already a shipped glob → name →
schema mechanism) minus the schema — a project would declare
`resources.tags.runbook: ["**/resources/*-runbook.md"]` in its config and get a tag with no plugin
API and no new security surface. **That half does not exist yet**: there is no `tags` key in
`packages/resources/src/schemas/project-config.ts`, so today the vocabulary is built-in only. A tag
that recurs across adopters would be a candidate to graduate into a built-in with smarter detection.

### `routable` — membership is not traversability

**Partially shipped today, independent of the projection schema.** `LINK_FROM_NON_ROUTABLE_FILE` is a
real, shipped validation code (`LINK_FROM_NON_ROUTABLE_FILE`, `packages/schema/src/validation-codes.ts:106-114`), and
`walk-link-graph.ts:74` already carries a `non-routable-source` exclusion reason. What's proposed
(🔷) is *modeling* that behavior as a clean projection property rather than logic embedded in the
walker:

- **Membership** — is this file parsed and in the projection? Determines whether VAT knows its links,
  anchors, and tokens, and whether a rewriter can reach it.
- **Routable** — do we follow links *out of* it, enqueueing its targets and charging them against
  depth limits?

**Decision: HTML is a member and is not routable** — a leaf VAT can read, not a door it walks through,
matching Anthropic's skill-authoring guidance (which routes exclusively through markdown). Once
`resource_tags`/`resource_zones` exist, `routable` would be a per-`(resource, zone)` fact, not a global
column — a file can be a traversal node in one lane and a leaf-only member in another — riding
`resource_tags` or a column on `resource_zones`. Today the same decision is enforced directly in the
walker rather than as a queryable row.

⭐ **Why this is policy and not taste.** Stated bare, "HTML is a leaf" reads as a preference; it is
not. Anthropic's skill-authoring guidance routes exclusively through markdown, and it does so by
silence rather than by prohibition: in the cached copy
([`docs/external/anthropic-skill-authoring-best-practices.md`](../external/anthropic-skill-authoring-best-practices.md),
fetched 2026-04-18, live page re-diffed 2026-07-30 with no substantive drift) **every reference
example is `.md`** — `reference/finance.md`, `reference/sales.md`, `advanced.md`, `FORMS.md`,
`form_validation_rules.md` — **every bundled script is `.py`**, and **HTML appears zero times**
(counted over that cache 2026-09-05). VAT's own two skill-facing docs say the same nothing:
`vat-skill-authoring.md` and `vat-skill-review.md` mention HTML zero times each (2026-09-05). So no
guidance on either side — vendor or ours — describes an HTML file as a step on a reference path,
which is precisely the question `routable` asks. What neither side licenses is *dropping* the file:
it still ships, and a rewriter must still be able to reach its links. That is the membership half.

<!-- @vendor-claim reviewed=2026-07-30 verify=Re-fetch https://platform.claude.com/docs/en/docs/agents-and-tools/agent-skills/best-practices, diff it against docs/external/anthropic-skill-authoring-best-practices.md, and re-run the count above — are all reference examples still `.md`, all scripts still `.py`, and HTML still absent? -->

⭐ **The consequence the design deliberately makes loud, which is the real argument for requiring
membership.** `SKILL.md → guide.html → diagram.svg` bundles `guide.html` and **drops
`diagram.svg`**. The walk treats the HTML as a leaf, so the installed skill carries a page whose
`<img src>` points at a file that is not there: a dead image, in the artifact the user gets.
Membership does not prevent that drop — the traversal rule makes it necessary. What membership buys
is that VAT can *see* it. Because the HTML member is parsed, its links exist as rows, so every
local-file link out of a non-routable member is recorded as a `non-routable-source` exclusion and
surfaced as `LINK_FROM_NON_ROUTABLE_FILE` instead of vanishing (`walk-link-graph.ts ›
recordUnfollowedLinks`; `isRoutable` is `parserKindForPath(…) === 'markdown'`, so a format gains a
routability answer in the same edit that gives it a parser — both verified 2026-09-05).

⭐ **Generalize past HTML — that is the reusable half; HTML is only the worked example.** The
membership requirement exists so that a drop the traversal rule makes *necessary* is still
**reported**. Strip membership and the identical skill ships identically broken, but nothing in VAT
can say so: the leaf's links were never read, so there is no row to exclude and no code to raise.
**Silent drop → reported drop is the whole argument.** Any future non-routable format inherits it,
and any proposal to keep a format out of the projection entirely — "we never follow it anyway" — is
a proposal to go back to the silent version. ⚠️ The mirror-image move is equally a membership
decision, not a tidy-up: `html-link` is deliberately absent from `follow`'s default and from
`claude-context-discovery.ts`'s `FOLLOWED_FORMS`, and adding it would make `vat inventory` report
members `vat build` does not bundle (`packages/resources/src/schemas/projection-blobs.ts:108-132`).

## 4. Tree-shape caching — a different layer from the object cache

[Resource Scanning and Object Caching §5](./resource-scanning-and-caching.md#5-whats-shared-whats-not)
names this split; this is where it matters for the projection specifically. Knowing *which* rows above
are still valid without re-deriving them from scratch requires a manifest of "what did the tree look
like last time" — and that manifest is inherently lane-aware:

- **Git lane**: the write-tree snapshot ([scanning doc §3.1](./resource-scanning-and-caching.md#31-the-git-lane)).
- **Non-git, anchored**: a proposed, unbuilt persisted manifest
  ([scanning doc §3.2](./resource-scanning-and-caching.md#32-the-non-git-lane)).
- **Non-git, ad hoc**: none — always a full crawl.

The object-level cache (§5 below) answers "have I parsed these exact bytes before, ever, anywhere" —
lane-agnostic, and the same regardless of which of the three cases produced the bytes. Tree-shape
caching answers "did *this* tree change since *my* last run" — lane-aware, and this is where a warm
run's actual wall-clock saving comes from. Conflating the two is the mistake this split exists to
prevent: a blob-SHA memo (🔷 proposed) is a lane-specific shortcut *into* the lane-agnostic object
cache, not a replacement for either layer.

🎯 **Target, per [fact-extractors.md](./fact-extractors.md) (I2, I2a): the extent key covers every
input its derivation observed,** including the code that derived it, the effective routing, git's
repo-local file inputs and binary. Every hit is
checked against the stat tuple under the racy rule, and every byte consumed is re-hashed at use.
Extent derivation stays full until the incremental extent lands, its design blind-reviewed.

## 5. Cache properties (parse cache, ✅ shipped stage 2)

🎯 **Target, per [fact-extractors.md](./fact-extractors.md): the namespace and eviction.** The
namespace isolates the shapes of the core and store-protocol tables and the code identity of the
store-protocol implementation, and only those. Instance schemas and extractor and resolve code
identity belong in the row-set key (each a field of the instance's `row_set_instances` row) and the resolve memo key, never in the namespace, so an extractor edit
misses only what changed. The package version leaves the namespace once every stored tier carries
code identity; until then the version-only namespacing below is what ships. Eviction
covers every tier, extents included, and never makes a running answer read facts as absent (I7). A
move or restore clears leases.

- **Disposable.** No durability promise, no generations, no compaction, no CI-restore contract, no
  on-disk format obligation to adopters. Recovery is "rescan." ⚠️ **OS purge is the eviction policy
  on macOS only** — `/var/folders` is atime-purged there, but Linux `/tmp` persists to reboot, so on
  CI runners and on most adopter servers nothing evicts anything and the cache grows without bound.
  See *Eviction and cache lifecycle* below for the 🔷 proposed design and the five defects a review
  found in the obvious version of it.
- **Location:** `<cache root>/<namespace>/parse/`, the cache root being `VAT_CACHE_DIR` or `normalizedTmpdir()/.vat-cache` (`vatCacheRoot()`). Uses `normalizedTmpdir()` from
  `packages/utils/src/io/fs/path-io.ts`, never raw `tmpdir()` — on Windows CI the latter returns 8.3
  short names. `$XDG_CACHE_HOME` is deliberately not used: `~/.cache` on Linux is not OS-purged
  either, so moving there would surrender the one platform that purges for free without gaining
  eviction on any platform that does not — while promoting a cache with no lifecycle into a
  long-lived per-user directory. That is the same platform asymmetry the bullet above states.
- **Confidentiality is mode `0700`**, and that's explicitly POSIX-only — `chmod` on Windows only
  toggles the read-only bit, so this mitigation does not carry to that platform.
- **Threat model, narrowed by what actually shipped.** The parse cache is *not* a full plaintext copy
  of the corpus: the caller that parses a file holds its content in memory (a `sha256` key is
  computed by reading the file; in a cached validation lane a snapshot member's bytes are read from
  git's object store when the parse needs them), and the content is re-attached from that read on every hit rather than stored
  again. Measured: cache entries total 484 KiB against a 2,322
  KiB corpus — 21%. The real exposure is link text and hrefs (`ParseFacts.links` stores whole
  `ResourceLink` objects — `text`, `href`, `type`, `line`, `nodeType`; a raw href can be a relative
  corpus path or an external URL), heading text, heading slugs, anchors, and frontmatter YAML source
  — not document bodies. `resolvedPath`/`resolvedId` are not populated by the link parser, so no
  absolute filesystem paths reach the cache via this route. A file on the credentials list
  (`data-credential-files.ts`) has none of this: its content key says `withheld`, the parse cache files
  and serves no such key, and `storableBlobFacts` and `assertWholeRowSet` refuse such a file's row that
  holds anything in a column of role `fileText`. Every new column declares its role. The tables of a tree
  (`extent` scope) have columns of that role too, but no write of theirs is checked: they are filled from what was
  read, and nothing is read of a listed file. `projection-column-roles.test.ts` names each such column.
  Three carve-outs: a URL is stored as written, login and query included, because a link check asks
  the real one (`vat cache clear` removes it); frontmatter is stored as YAML
  **source**, so any secret sitting in frontmatter is stored verbatim; and this narrowing is about the
  **parse cache only** — the projection's own `blobs.bytes` column, and any linked-content fetch
  cache, are separate tenants where the full-copy reasoning still applies.
- **The namespace is the VAT version, and nothing else.** It has one input: the package version
  (e.g. `0.1.42`), the same for an installed build and a source checkout of that version, so every
  machine and every checkout on one version shares one cache. Within one version the cache is not
  invalidated by a change to VAT's code or to the dependencies it resolves: a parser edit, a
  dependency resolving another minor under a semver range, a skill-text pattern edit or an added
  optional field all leave the namespace where it was, and entries written before the change are
  served after it. That is the ruled trade, keeping invalidation simple: a developer who changes
  what VAT derives clears the cache when they want a cold one (`vat cache clear` deletes the whole
  cache root; `vat cache prune` removes every other version's namespace and every other-shape
  store). VAT's own CI is not exposed: its `actions/cache` key hashes `bun.lock` and the `src/` of
  the packages the CLI runs (`.github/workflows/validate.yml`). Earlier builds digested more into
  the namespace (a checkout's path, `ParseFactsSchema`'s shape, the skill-text declaration, the
  resolved dependency versions, and before those a build fingerprint of the emitted parser modules,
  rejected at 65 namespaces holding 267 MB); none survives. A hand-bumped
  `PARSER_BEHAVIOR_REVISION` was rejected too: a second versioning scheme carried alongside the
  version. Three earlier hand-bumped constants are gone on the same reasoning
  (`CONTENT_KEY_SCHEMA_VERSION`, `PARSE_CACHE_SCHEMA_VERSION`, `PARSER_BEHAVIOR_REVISION`).
  `external-link-cache.ts` followed, and is the interesting case: it is a tenant that deliberately
  lives OUTSIDE the namespace — external reachability is a fact about the world, not about this
  build — so it has no directory rename to fall back on, and `ExternalLinkCacheEntrySchema` at its
  read boundary has to carry the whole load, with its TTL bounding the one class a schema cannot see.
  No hand-bumped cache version remains anywhere in the package.
- **Entries are content-named and written by atomic rename**, so concurrent processes racing on the
  same key are benign rather than merely unlikely.
- **Frontmatter is cached as YAML source, not serialized JSON.** A round-trip through `yaml.parse` →
  JSON loses information (`.inf` → `Infinity` → `null`, `.nan` → `NaN` → `null`, `!!binary` → `Buffer`
  → an object literal; cyclic anchors make `JSON.stringify` throw). Storing the source and re-parsing
  on read is cheap and lossless. (The *projection* column, §2 above, stays JSON — that's a query
  surface, not a cache round-trip, and the two are not the same decision.)
- **Every entry is validated against `ParseFactsSchema` on read**, element by element, not by a
  structural spot-check. An entry whose *shape* this build cannot account for — a wrong field type,
  a fact the envelope has no field for — is a miss. The one shape change it cannot see is the
  addition of an **optional** field, where "written before the field existed" and "legitimately
  absent" are the same bytes. No validator can separate those; across releases the version
  namespace above keeps the two kinds of entry apart, and within one version the developer who adds
  such a field clears the cache.
- **Fail-soft covers corruption, not wrongness.** Any read failure is a cache miss; any write failure
  is a no-op. Neither that nor the schema above covers a well-formed entry bound to the wrong
  content — that is what the scanning doc's key rules exist to close.
- **Bad input never breaks the cache.** A file with invalid HTML or unparseable YAML produces a
  `ParseFacts` entry carrying `parseErrors`/`frontmatterError`/`unresolvedReferences` rather than
  throwing — and because those fields are part of the cached entry, re-validating an already-known-broken
  file's re-parse is free on the next run (validation itself still runs over the rehydrated result).
  (The proposed `blob_conditions` table in §2 would formalize this as its
  own row shape; today it's fields on the same cache entry.)

### Eviction and cache lifecycle (🔷 proposed)

**Nothing evicts the parse cache, and on Linux nothing ever will.** The bullets above describe a
cache with no lifecycle at all: entries are written and never removed, and the only de-facto GC is
the platform accident named in the *Disposable* bullet. That makes this strand **independently
justified** — it is worth building whether or not any content-identity work ever follows it, because
it is the only thing standing between an unbounded `/tmp` directory and every long-lived CI runner
or adopter server. `vat cache clear` is the whole of the current answer, and it is a manual one.

The shape under consideration is mark-and-sweep: a **manifest** of the content keys a tree still
roots, plus a periodic sweep that drops entries no manifest reaches. A design of exactly that shape
was reviewed on 2026-08-17 and **five defects were found**. They are recorded here because every one
of them will be re-hit by whoever builds this, and four of the five are silent when they go wrong.

1. **Fail-soft is inverted for a root set.** Everywhere else in this cache a corrupt read costs one
   reparse; a corrupt *root set* deletes everyone else's entries. A run killed mid-write leaves a
   truncated manifest that parses cleanly as a **smaller** root set, which is a valid-looking
   instruction to delete. Required: the manifest is written by atomic temp+`rename`, the same
   discipline the entries already use; an unparseable or unexpectedly-absent manifest **aborts the
   sweep** rather than reading as empty; and the manifest is written **before** the entries it roots.
2. **Nothing roots the SHA-256 keyspace.** "Non-git corpora need no root tracking" and "drop blobs
   unreachable from any root" are individually reasonable and jointly delete every SHA-256 entry on
   the first sweep. That keyspace needs an explicit exemption — separate directories per keyspace,
   so the sweep cannot reach it by accident — and then a retention policy of its own, because
   `~/.claude/plugins/` churns on every plugin update and grows forever inside the *live* namespace.
3. **Manifest identity is the worktree path, never the tree hash.** Tree-hash keying mints a fresh
   manifest per edit — on the order of **200 a day at ~55 KB each** on an active checkout — and
   makes the effective root set the union of every intermediate tree state, so nothing is ever
   unreachable and the sweep never collects. The tree hash is only an "unchanged ⇒ skip the rewrite"
   validator, and it is unsound even for that alone: root sets are **command-scoped**
   (`vat resources validate` on a subtree parses a different blob set than `vat build` does), so
   a manifest update is **union, never replace**.
4. **Namespace-level removal is the write-time TTL that was already rejected.** Dropping a whole
   namespace directory on age has only one signal available — mtime — and a namespace serving 100%
   warm hits writes nothing. It therefore looks stalest exactly when it is most valuable.
5. **No name grammar and no lock.** "Delete what is not in the live set" would eat `auth-<user>/`
   and `external-links.json` — tenants that deliberately live outside the namespace, and now outside the cache root, in `<tmpdir>/.vat-link-cache` (see the
   namespacing bullet above) and whose contents are **not** freely re-derivable, since link auth
   needs credentials. That is data loss, not a cache miss, so the sweep needs a name grammar stating
   what it is permitted to consider in the first place. And the `last-swept` marker has to be
   *acquired* — `O_EXCL` or rename — with stale-lock recovery, because a CI matrix, or this repo's
   own three test suites, would otherwise sweep concurrently; `cache/clear.ts` already documents
   that shape producing `ENOTEMPTY`. Neither the manifest nor the marker gets `isSafeShardDir`'s
   ownership/mode hardening as the design stood, so in a world-writable `/tmp` a local user could
   plant a marker and **silently disable sweeping** for everyone on the box.

## 6. Deliberately not built: history and temporal replay

Replaying the projection across a repository's history — "what did this corpus look like at commit
X" — is **not built and not planned.** It is recorded here rather than dropped for two reasons: two
live invariants keep the door open and are breakable by someone who does not know why they exist,
and one finding dissolves most of the demand for the door.

**The two invariants, both live today:**

- **`parseMarkdownContent(content)` must stay content-only.** It takes bytes, not a path, so a blob
  that is not on disk — one read straight out of `git cat-file` — is parseable. Adding a path
  parameter or an `fs` read to that signature would close history permanently, silently, and for a
  reason having nothing to do with history.
- **Nothing path-, origin- or commit-derived may ever enter the cache key.** The content key is
  `<parserKind>.<keyKind>.<hex>` over bytes (§2), and this is one of the reasons: the same blob parsed at
  HEAD and parsed at a commit from last year must land on the same entry, or any historical pass
  re-parses the entire corpus from cold.

  🎯 **Target, per [fact-extractors.md](./fact-extractors.md):** nothing path-, origin- or
  commit-derived enters the content key or a row set's key (its
  [row-set identity](./fact-extractors.md#row-set-identity)).

**Validation stays HEAD-only by design**, and that is not a gap waiting to be filled. Checking a
historical document against today's config is an anachronism — it reports findings that were not
findings when the document was written, under rules that did not exist.

🎯 **The finding that dissolves the project.** The highest-value temporal question anyone actually
asked for is **provenance staleness** — a document citing sources that have since moved on. That
needs *"last commit touching X versus last commit touching Y"* for a few hundred paths. It does not
need a replay of anything. It is a product feature reachable one `git log -1` at a time; replay is a
research project, and the two were only ever conflated because both contain the word "history."

The price of the replay road is four problems inherited from the prototype, recorded so the price is
visible before anyone pays it: `commits.seq` used as a **replay-range ordinal**, which silently
changes meaning the moment commits are appended; **per-commit edge snapshots** — 1.9 M rows for 400
commits — where a change-log is the shape that data wants; **`--first-parent` only**, so everything
merged in is invisible; and **`(ref, commit)` needed as the identity** for any multi-branch corpus,
which a bare commit key cannot express.

## 7. Status

- ✅ **Shipped** (stages 1b/2): the pipeline restructure and the object-level, content-addressed parse
  cache described in §5.
- ✅ **Shipped** (stage 3, schema only): the projection table shapes as Zod schemas with
  generated JSON Schema, carrying no contract-version constant. `PROJECTION_TABLES`
  (`packages/resources/src/projection/table-registry.ts`) is the enumeration — read the count there
  rather than from prose here, which is how "ten" survived three tables past its truth. Includes the `blob_links` →
  `blob_references` rename — the old name was a claim the data cannot make (a markdown link is
  certainly a link, an `@`-prefixed token is not), so the table now records syntactic shape and
  lexical features rather than classified link types. Classification needs the corpus, and the
  parse cache is content-addressed across corpora — the same bytes share one blob-keyed row
  everywhere they appear, so a fact true in one repository and false in another cannot live on
  that row. §2's table above already reflects the new name.
- ✅ **Shipped** (stage 3): population of those tables from `ParseFacts`/`ResourceRegistry` at
  runtime, and export.
- 🔷 **Proposed** (beyond stage 3): the git-lane and non-git-lane change-detection manifests from
  the scanning doc; the blob-SHA memo. 🎯 Per [fact-extractors.md](./fact-extractors.md), the
  git-lane change-detection delta is **not decided** — extent derivation stays full until the
  incremental extent's design passes a blind review — and the non-git manifest stays proposed.
- 🎯 **Target, per [fact-extractors.md](./fact-extractors.md): the fact store** — per-file row sets
  keyed by their [identity](./fact-extractors.md#row-set-identity) in the `row_set_keys` ledger, extent facts, per-run hydration and the extractor contract, governed by that
  document's invariants and its [hazard register](./fact-extractors-hazard-register.md).
- ✅ **Shipped** (stage 4): `resource_tags` has a producer. `AgenticConventionContributor`
  (`stratum: 'base'`, `readsBlobs: false`) classifies every realization by path and emits the
  convention vocabulary plus a `loading` row; it is registered in the repo-wide lane after the
  enumerator whose realizations it reads. It is a *contributor*, not a schema change — the table's
  key `('resourceId','tag','value','source')` is unchanged. The six extent contributors still
  return `tags: []`, which is the rule `git-extent.ts` states: tags are for classification
  contributors.
  - ⛔ **Three conventions carry no `loading` value, on purpose.** `rules-file` (Anthropic
    documents that a rule *without* `paths:` frontmatter loads unconditionally, so the class is a
    frontmatter fact and this lane declines to parse), `agents-md` (Claude Code reads `CLAUDE.md`,
    not `AGENTS.md` — an `AGENTS.md` is charged only where a `CLAUDE.md` imports it, making the
    class a property of the import graph), and every path matching nothing. A missing row is the
    positive statement *"a path cannot answer this"*.
  - `changeset`, `deferred-source`, `deferred-dest` and `entry-point` were dropped from the
    vocabulary the earlier draft listed: the first belongs to the npm Changesets release tool that
    no agent harness reads, and the other three are the skill packager's and a lens's outputs
    rather than functions of a path.
- ✅ **Consumed as of 2026-08-23.** `resource_tags` has its first reader: the claude-context lens
  reads the `claude-md` and `rules-file` tags to decide which realizations set an instruction chain
  (`packages/resources/src/projection/claude-context-regions.ts › instructedDirectories()`, consumed by
  both `claude-context-relations.ts` and `claude-context-cost-map.ts`). It surfaces as published rows
  — `claude_context_chains` / `claude_context_loads` via `vat resources query` / `vat resources
  check`, and a whole-tree cost map via `vat claude context` — never as a check folded into
  `vat resources validate`; a validation run must not emit findings nobody asked for.
  `lens_entry_points` remains unbuilt, and neither reader joins against it. A populated table is
  still not evidence of a *useful* one any more than a typed one was evidence of a populated one;
  what changed is that this one now has a consumer that would break if it went empty.
- ✅ **Shipped: `claude_rule_patterns`, the thirteenth materialised table.**
  `ClaudeRulesScopeContributor` emits one row per `paths:` glob of one `.claude/rules` file — see
  §3's row and [zones.md §4](zones.md#the-claude_rule_patterns-table--four-statuses-one-witness)
  for the key, the four statuses and why a witness rather than a match count. Every resources lane
  registers its producer, so it is populated whichever verb wrote the store; `vat resources query`
  and `vat resources check` are the verbs that read it.
- ✅ **Shipped: `harness_blob_facts` and `harness_blob_imports`, the fourteenth and fifteenth
  materialised tables** — a coding harness's own `@`-import extractor, injected-text measure and
  `paths:` reader, as content-keyed facts partitioned by `harness`
  ([zones.md](zones.md#harness_blob_facts-and-harness_blob_imports--a-harnesss-content-rules-derived-on-reach)).
  Unlike the other blob facts, these are derived lazily — only for the blobs one harness's entry
  points and declared import extents reach — by a harness pass inside `populate()`'s closure
  fixpoint; an absent row means "not reached", never zero, and a strict reader throws rather than
  coercing it. The `claude-import` closure dialect and `vat claude context` read them; the loader
  differential (`packages/resources/test/helpers/claude-loader-differential.ts`) holds both to a
  reference port of the binary.
- ✅ **Shipped: the first consumer that is a RULE.** `CLAUDE_RULE_GLOB_INERT` ships as the built-in
  check `claude-rule-glob-inert` — a TypeScript predicate over `claude_rule_patterns` carrying a
  documented `sqlTwin`, run whether or not a project declares any `resources.checks`. The invariant
  that keeps a default-on rule from making the query engine mandatory is
  [cli.md](./cli.md#-no-built-in-check-may-be-sql); the code's entry is in
  [validation-codes.md](../validation-codes.md#claude_rule_glob_inert). Its companion
  `claude-rule-frontmatter-invalid` reports the rules files whose frontmatter did not parse — the
  ones whose globs never reached the pattern table
  ([validation-codes.md](../validation-codes.md#claude_rule_frontmatter_invalid)).
- ✅ **Shipped: a declined symlink is a row, not a silence.** The filesystem extent still realizes
  no symlink path, but every link its enumerator met is a `realization_conditions` row at the
  link's path — `EXTENT_SYMLINK_NOT_REALIZED`, or `EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT` when the
  target resolves outside the root, `EXTENT_SYMLINK_TARGET_UNRESOLVED` when it resolves to
  nothing, or `EXTENT_SYMLINK_TARGET_UNREADABLE` when the OS refused or failed the lookup, or
  the link's chain was refused before the kernel was asked — a hop through a network path, which
  a Windows kernel would answer by offering the operator's credentials to the host (class
  `refused`, errno `LINK_CHAIN_REFUSED`). Its class is in the row's `targetFaultClass` column,
  never only in `message`; a query about declined
  links asks for all four
  ([validation-codes.md](../validation-codes.md#extent_symlink_not_realized)).
- ✅ **Shipped: per-run hydration.** A run database holds only the projection tables the run's
  statements name, with the run's own rows in canonical order; schema introspection, the
  connection-state functions and `#` parameters refuse, and the containment the query lane's header
  describes is a test (`projection-containment.integration.test.ts`).
- ✅ **Shipped: the store is on by default.** The extent- and blob-scoped tables now cross
  invocations without an opt-in (`VAT_PROJECTION_STORE=off`, or `VAT_CACHE=0` for every cache, is
  the way back), and the blob tier is bounded by a byte budget over its `blob_keys` ledger rather than growing without
  limit. A stored blob row names its content key by that ledger row's number, as a row set's rows do
  ([the row-set tier](#the-row-set-tier-shipped-for-the-data-and-ts-instances)). [`packages/projection-sqlite/README.md`](../../packages/projection-sqlite/README.md) owns
  the layout, the retention and the measurements.

> ✅ **The Zones revisions below have LANDED** — this note is kept as the record of what changed and
> why, not as a warning about pending work. Zone modelling was originally deferred past population
> and moved to the front, because the capabilities that justify the projection are all *cross-zone*
> questions. `packages/resources/src/schemas/` now implements every revision listed here.
>
> ⚠️ **§2 above has not been swept for this and still describes the pre-Zones shape in at least two
> places** — it calls `resource_realizations` a table the projection "does not yet carry", and keys it
> on `zone_id` where the shipped schema uses `extentId`. Read
> `packages/resources/src/schemas/projection-*.ts` as the authority until that sweep lands.
>
> Revisions, each forced by a concrete case rather than by taste:
>
> - **`resources` becomes an entity table** keyed by an opaque identity — `hash(rootId,
>   canonicalPath at first observation)`. Zero realizations is legal, so a plugin known only from a
>   marketplace manifest is a resource.
> - **Twelve columns move to `resource_realizations`** — `contentKey`, `mtime`, `exists`,
>   `isDirectory`, `gitignored`, `isSymlink`, `symlinkResolves`, `dir`, `depth`, `ext`, `pathLower`,
>   `basenameLower`. All are properties of a path in a zone. `contentKey` forces it: the packager
>   rewrites content into bundles, so a resource's source and dist realizations have different bytes.
> - **`(extentId, path)` is unique**, with collisions emitted as condition rows — two source paths can
>   flatten to one dist slug, and that diagnostic currently survives only inside a `catch`.
> - **`edges` splits into `edges` + `edge_resolutions`** with a candidate ordinal and a score. A scalar
>   target cannot express ambiguous resolution or scored inference, and collapsing candidates to one
>   winner is the last-write-wins behaviour per-**resolution-context** resolution exists to remove.
>   (This line said "per-zone" and contradicted the corrected §3 row above; the shipped key is
>   `contextId`, not a zone id.)
> - **`edges` gains `origin`** (`authored` / `implicit` / `inferred`) and a nullable reference ordinal,
>   because implicit edges have no blob row; `kind` opens.
> - **`ZoneKindSchema` and `resource_tags.source` open**; `role` moves to the zone entity and loses its
>   `tree` gating. `collection` is **retained** as a zone kind — a collection's `frontmatterSchema`
>   determines which frontmatter values are references at all, which is the interpretation facet.

### The row-set tier (shipped for the data and ts instances)

A second per-file stored tier beside the blob tier, governed by
[fact-extractors.md](./fact-extractors.md) I3, I6 and I10. Its first instance is `data`: JSON,
JSONC, JSON Lines and YAML files and `.npmrc` as rows (`resources.extractors.data` routes them). Its second is
`ts`: TypeScript and JavaScript files as their module surface (`ts__files`, `ts__imports`,
`ts__import_names`, `ts__exports`), parsed by the vendored TypeScript's `createSourceFile` in the
parse worker, routed by extension over git content only (`resources.extractors.ts`). The relations
and the config of both are in
[`packages/cli/docs/resources.md`](../../packages/cli/docs/resources.md).

- **Identity.** A row set's [identity](./fact-extractors.md#row-set-identity) is eight key columns
  and no hash over them (`RowSetId`, `row-set-id.ts`): the content key, the instance, the variant, and
  five digests that are empty for `data` and `ts`. Its tables are a registry of their own, `ROW_SET_TABLES`
  (`row-set-table-registry.ts`), each belonging to one instance and carrying `blob` and `variant` at
  the head of its primary key. The store keeps neither in a row: a stored row leads with the number of
  its `row_set_keys` row, in a `WITHOUT ROWID` table, and a read or a copy answers the two columns
  from the ledger. Exactly one table per instance is its head (`data__files`, `ts__files`), one row
  per stored row set. `storedRelationSpecs()` (projection plus row-set tables) and
  `queryableRelationSpecs()` (those plus derived relations) are the only ways to iterate the
  registries (`local/registry-iteration`). Rejected: row sets as partitioned blob tables, which
  would share the blob tier's ledger and budget, so one large data corpus would evict markdown
  facts and the blob coverage predicate would have to read them.
- **Ledger and budget.** `row_set_keys` (`rowSetId`, `instanceId`, `contentKey`, `variant`, `writtenAt`,
  `bytes`), its bytes measured by `storedRowBytes`, the measure `blob_keys` uses, over every value of the
  stored rows, their number included (8 bytes a row), and of the ledger row itself, so a row set with no
  rows still has a cost. `instanceId` names a row of `row_set_instances`, which holds the instance and its
  digests once for all its files, is in no budget, and leaves with the instance's last ledger row. The budget is
  `openSqliteFactStore`'s required `rowSetTierBudgetBytes` (the CLI passes
  `DEFAULT_ROW_SET_TIER_BUDGET_BYTES`), independent of the blob tier's: filling either tier evicts
  nothing from the other. It has to exceed what one run holds: a run never evicts its own row sets, but a
  later one that reaches few files evicts the rest of a full run's. One eviction routine serves all three tiers (blob, row-set and reduce) over a declared tier (its ledger,
  budget and the column naming a member): past the budget it goes down to nine tenths of it, so a full tier does not
  evict on every write. It reads the ledger outside the write lock and deletes in short transactions once the write has committed. A run that passes a tier's budget by itself says so once on
  stderr for that tier (`onTierPastBudget`), with no finding and no change of exit code; a row set leaves every table of its instance together with
  its ledger row, in one transaction.
- **Writer.** `FactStore.writeRowSets({ sets, coveredAtRead, restampsCovered })`, all required. `sets` carries the
  complete row sets the run extracted, each beside its id; `coveredAtRead` the ids of the others it
  holds, with no rows. Together they are the held row sets. In short transactions, so that no other run waits long for the lock: (1) every row set
  of `sets` is recorded in the ledger, which answers its number, then its old rows are deleted and the
  write's inserted under it; (2) with `restampsCovered`, which a run sets on its first write alone, every covered one still in the
  ledger is re-stamped in place, its rows and recorded bytes kept; (3) when the tier is past the budget, evict down to nine tenths of it, never a held row set, and answer how many went. A row set that lacks a
  table, has other than one head row, or holds a row of another blob or variant is refused.
  Only successes are stored (I6), but for an adopter map's failure that its file's text decides. The row-set writer contract (`@vibe-agent-toolkit/resources/testing`)
  runs against the SQLite store and the test double.
  **Amendment to the design:** the design had the writer replace a covered row set evicted between
  the read and the write. It cannot: the write holds only that row set's id. Such a row set is left absent; the copy's ledger check
  finds it missing and the query lane's one retry extracts it again, into the run's private file.
- **Reader and coverage.** The run's one reader (`stored-reads.ts`) holds each table of a row set
  from one read, and reads only what it was asked for and does not hold, adding no table. The answer
  is a map: a row set has an entry exactly when the ledger held it, read in the rows' transaction,
  and one found absent is forgotten whole. `rowSetCoverage` (`store-hydration.ts`) is the one
  predicate: a row set is covered exactly when its entry has its head row, so the stage names the
  head table when it judges coverage.
- **Demand.** The row-set stage runs only when a statement names a relation of an instance
  (`rowSetDemandOf`, `instanceDemanded`): the `data` instance for a `data__*`, `workspace_*` or
  `tsconfig_*` relation (a `workspace_*` relation also demands the workspace step, a `tsconfig_*`
  relation the tsconfig step and the workspace step for its links), the `ts` instance for a `ts__*`
  relation or `ts_imports`, and both for a resolved import graph relation (`ts_import_targets`,
  `ts_program_files`, `ts_import_conditions`), which also demands the tsconfig and workspace steps. An instance
  no statement demands is neither routed nor extracted, so a run naming only `data__*` relations
  loads no TypeScript. A run that names none reads, decodes, extracts and writes no row set (the
  `rowSet.*` work counters stay zero).
- **One stage over instances.** `data-stage.ts` drives every instance through one route,
  coverage, extract, write and read-back path; an instance is a descriptor
  (`row-set-instances.ts`: its identity's digests, routing decision, parser, tables, routes
  relation, and its no-rows finding and remedy), never a copy of the path. The stage's runner
  (`runDataStageWithReads`) takes its descriptors as an argument and is typed for none of them; the
  exported `runDataStage` hands it VAT's own list, `data` and `ts`. The
  instances that route a file to one parser under one variant share one parse job. A routed pair with no
  rows is one run-failing finding per instance (`DATA_FILE_NO_ROWS`, `TS_FILE_NO_ROWS`), and every
  relation of the instance answers from its other pairs. One batched writer serves every demanded
  instance: each byte-bounded batch names every row set the run holds, of every
  instance, so one instance's write never evicts the other's held row sets.
- **The data stage.** After population, over the bound extent's realizations: route each path
  (`dataRouteFor`, `tsRouteDecision`), read the covered row sets' head rows, extract the rest from the bytes the run
  already holds (through the run's one content reader; bytes whose key no longer matches are
  `BLOB_CONTENT_CHANGED`), in the parse pool under the population's parse limits, write them, and
  read the written head rows back through the reader. In-process consumers (`data__routes`,
  `ts_imports`, the resolve steps) read only through the reader, so a cold run decodes what it just
  wrote at most once.
- **Write, then copy.** With a store open, every named row-set table is copied inside SQLite
  (`StoredRows` with `tier: 'rowSet'`), found through the ledger by whole identity, never by
  independent sets of its fields, which would admit the same bytes' row set under another variant or
  another digest; the ledger is
  checked in the copy's transaction. With no store, the tables hydrate from the run's own rows. A
  relation never mixes the two in one attempt. Copy eligibility is derived from the spec
  (`isCopyEligible`): a stored, unpartitioned relation whose every primary-key column is the content
  key, an ASCII enum or an integer, so `ORDER BY` the key equals `compareRows`. Eligible is not
  copied: which relations a lane copies stays the lane's decision.
- **`data__values` is one SQL statement**
  ([`data-values.ts`](../../packages/projection-sqlite/src/data-values.ts)). The data stage hands
  over the routes and the nodes' source, and hydration joins them inside SQLite, from the store or
  from the run's own rows, so no node row is decoded for it and there is no second definition.
- **A store that cannot keep the run's row sets.** A row set evicted before the copy refuses that
  attempt (`StoredRowsEvictedError`, tier `rowSet`, naming the ids), and so does a store that fails
  before it (`PROJECTION_STORE_LOST`), the blob tier's eviction and a stored reduce's. The query lane
  then runs the attempt once more over a **private file**
  ([`private-store.ts`](../../packages/cli/src/utils/private-store.ts)): a store of the run's own in a
  fresh `vat-private-store-*` directory under the temporary directory, whose tiers have no budget. The
  population comes from the run itself, and the data stage extracts every row set again and writes,
  reads and copies it there as it does in the machine's store, so the 64 MiB a run may hold in hand
  does not apply and no other run can evict from it. A run whose store is already lost when the stage
  begins goes to its private file at once. Nothing is copied over from the machine's store. Which store
  keeps the row sets is one choice (`withRowSetStore` in
  [`projection-query.ts`](../../packages/cli/src/utils/projection-query.ts)); the stage is told nothing,
  so an instance added to it needs nothing for this.
  - The file is closed and deleted once hydration has copied from it, before any of the caller's SQL
    runs. It is deleted too when the run fails, and when a signal ends it, at the next turn of its event
    loop. The copy is synchronous, so the run turns the loop after deleting the file and before it goes
    on: a signal that came during the copy still ends it. A supervised run is ended by a SIGKILL, so its
    file lies in the directory its supervisor removes. Only a SIGKILL or a
    crash (running out of heap, say) of a run nobody supervises leaves it behind.
  - When the machine will not make, open, write or read the private file, the attempt starts again and
    holds its rows in hand, up to the cap. Rows past the cap refuse the run
    (`BACKEND_UNAVAILABLE`, naming the file and why it failed), never a file. A failure that is VAT's own
    (a call SQLite does not take, a broken constraint) surfaces as it is.
  - A supervised run reports each file an adopter's map runs on (`madeRows` in the progress log), whatever
    the state of its store: how long a first run over all of them takes is the maps' to decide. It reports
    each other file it computes once it has lost its store or its rows, or once a row-set write of its own has pushed other rows out of the tier
    (`writeRowSets` answers how many), so from then on its budget bounds one file and not the whole. The
    last case is a store that was full before the run began, whose rows for this tree another run pushed
    out. The first write comes after 16 row sets, the next each time as many again are waiting, and any
    write sooner at 64 MiB of rows' JSON. So a run learns that its store is full from its first 16 files,
    and that it has filled since by the time it has computed twice as many files as fitted. What comes
    before is held to the budget as a whole. So is a population that maps no file and whose store has room for it without pushing
    anything out, which reports once, when it is done; a store in regular use may be at its budget, and
    then a first population reports file by file once it passes its first 16 row sets. Blobs pushed out of the blob tier are not
    counted: that tier is written once, when every document is parsed.
  - A report that fails is dropped, and the next file reports again: no file is refused for it.
  - A run with the store turned off, or over a tree git cannot key (outside a repository, or with a
    sparse index that hides a file on disk: `git-tree-key.ts` has the cases), has no private file: it holds its
    rows in hand, up to the cap.
- **Positions.** Every instance's `line` and `column` come from one line index
  (`projection/line-index.ts`, `lineStarts` and `positionOf`): 1-based lines over the decoded text
  (BOM stripped) with CR, LF and CRLF each one break, and 1-based columns in UTF-16 code units. So a
  position means one thing in every relation; U+2028 and U+2029 are not breaks, where TypeScript's
  own line map counts them.
- **The ts instance's parse.** Each variant (`ts`, `dts`, `tsx`, `js`) parses under one fixed
  synthetic name with an explicit script kind, so a row set depends on the bytes and the variant
  alone; any parse diagnostic is `TS_PARSE_ERROR`, never rows from a recovered tree. A scanner pass
  counts nesting before the parse, so a file nested past `outputDepth` is refused before anything
  recurses. The job runs under the document limits, not the data instance's larger output caps.
  `ts__routes` and `ts_imports` are derived per run: `ts_imports` joins each routed `facts` pair's
  imports to the facts that depend on the path or the running Node (`package`, `builtin`,
  `lexicalTarget`).
- **Values.** A `scalar` column (`data__nodes.value`, `data__values.value`) is stored with no
  declared type, so SQLite keeps the class it is given, decided from the row's `type` and `lexeme`:
  a string is TEXT; a boolean INTEGER 1 or 0; a number whose lexeme is an integer within the safe
  range INTEGER; any other number REAL; null, an object or an array NULL. An integer lexeme is an
  optional minus and digits, one rule for every variant, so a YAML `0x1F` or `+1` is REAL. Rows are
  encoded and decoded only by `encodeRow`/`decodeRow` in projection-sqlite, which see the whole row.
- **Resolve steps and the declared-reads handle.** A relation that depends on many files (the
  workspace relations, `workspace-packages.ts`) is a resolve step: derived per run from row sets,
  never stored. It reads only through the declared-reads handle (`declared-reads.ts`), built over
  the data stage's one backing (the run's reader store on, the stage's rows in hand store off), so
  a step cannot tell which it has. The handle answers in a fixed order: a pair outside the step's
  declared set throws, naming it, whether or not it is routed; a declared pair the routing does not
  read under that variant is `DATA_REQUEST_UNROUTED`, saying why (unrouted, excluded, refused by the
  credentials rule, routed as another variant, not in this run), and nothing is extracted on request (I4); a `json` pair the
  routing reads as `jsonc` is not refused but reads the `jsonc` row set, since valid JSON gives
  identical nodes under either; a routed pair is its rows, or its `data__routes` code when it has
  none. Many pairs in one request are one backing read.
  The step reads no disk input: every fact it needs (the root `package.json` and
  `pnpm-workspace.yaml`, each member `package.json`) is a row set like any other, and whether a
  lockfile or `.yarnrc.yml` exists is asked of the run's paths, never their content.
- **What the workspace step answers.** `workspace_dependencies.targetPath` is the member a
  dependency names (a `workspace:` path, `file:` or `link:` by directory, anything else by the
  dependency's name), a structural fact of the repository, never the package an installer would
  link: that depends on registry versions, version checks, user-global or environment settings and
  catalogs, none of which a repository holds. Policy over how a
  dependency is written is a check in SQL over `protocol` and `range`
  (`protocol <> 'workspace' AND targetPath IS NOT NULL`). Every rule and code:
  `packages/cli/docs/resources.md` and `docs/validation-codes.md`.
- **What the tsconfig step answers.** The `tsconfig_*` relations (`tsconfig-step.ts`) are a
  resolve step over the same handle, plus the run's `git_content` listing and a parse job. It reads
  the scripts of every routed `package.json` for compiler invocations, then parses the configs they
  name and their `references` closure with TypeScript's config parser in the parse worker, never a
  Program and never on the main thread. The parser's host answers file and directory existence from
  `git_content` alone and reads a config only as JSON rebuilt from its held `jsonc` rows; a read it
  does not hold ends the wave, is read through the handle, and the job runs again until a parse asks
  for nothing new. One refusal refuses all eight relations. Every rule and code:
  `packages/cli/docs/resources.md` and `docs/validation-codes.md`.
- **Workspace links.** Both TypeScript hosts present the `node_modules` an isolated (pnpm) install
  would: one link table (`workspace-links.ts`), built from the workspace step's rows, puts a link at
  `<D>/node_modules/<name>` when the workspace manifest in `D` declares `<name>` and `<name>` names a
  member. A host answers a linked path from the member's git content and answers every path with
  the member's spelling; nothing else under `node_modules` exists. So a `tsconfig_*` demand runs the
  workspace step too, and publishes its relations only when one is named.
- **What the TypeScript resolve step answers.** `ts_import_targets`, `ts_program_files` and
  `ts_import_conditions` (`ts-resolve-step.ts`) are a resolve step that runs after the tsconfig step,
  over its parsed configs (held in memory, never a relation), the `ts` instance's rows, the link
  table and `git_content`. TypeScript's resolution is synchronous, so the step reads every pair it
  can need through the handle first (the `ts` pair of every routed TypeScript or JavaScript file, the
  `json` pair of every `package.json`), then resolves on the main thread with TypeScript's own
  functions: one resolution cache pair per walked config, the mode and module-ness of a
  reference asked of a stand-in source file built from the row's columns, and an output map from
  TypeScript's `getOutputFileNames` that turns a member's built output path back into its source.
  Its host is a virtual isolated install with no disk behind it. It is the one main-thread importer
  of the vendored TypeScript; one refusal refuses all three relations. Every rule and code:
  `packages/cli/docs/resources.md` and `docs/validation-codes.md`.
- **Not built yet.** The row-set keys of the built-in instances carry no extractor code identity, contract
  identity or runtime tuple (they follow the namespace rule: clear the cache after an extractor change within
  one version); an adopter map's carry its code and the runtime.
  Built, per [fact-extractors.md](./fact-extractors.md#reduce-judging-across-files): the
  tsconfig step and the TypeScript resolve step are stored reduces in a tier of their own, keyed by
  their recorded calls (I0, per its soundness enforcer). A claimed data file's `dataSchema` verdict is
  stored in the same tier, keyed by its row set and the schema set's digest. An adopter map's row sets are in the row-set tier, keyed by their
  [row-set identity](./fact-extractors.md#row-set-identity), and what its module declares in the reduce tier.

## Related

- [Fact Extractors](./fact-extractors.md): the decided target for this store, with its map-and-reduce shape, invariants I0 to I12,
  settled decisions and their rejected alternatives; every 🎯 note above defers to it. Its
  [hazard register](./fact-extractors-hazard-register.md) lists what the store enforces or accepts.
- [Zones](./zones.md) — the lens model these tables are read through: storage vs. viewer zones,
  per-zone resolution, resource identity and realizations, and the contributor seam.
- [Resource Scanning and Object Caching](./resource-scanning-and-caching.md) — the input side: how
  bytes are discovered and read, and the object-level cache this document's tables are built from.
- The design journey behind this document — rejected approaches, falsified claims, and the
  measurements that produced these decisions — is captured in the committed docs and in the code
  itself. There is no separate design spec to consult, and no uncommitted one is coming back. Within
  this document: the columnar-engine spike and the correction that refuted its premise (§2), the
  eviction design and the five defects a review found in it (§5), the namespace rejections and what
  replaced them (§5), and the history road and the finding that dissolves it (§6). Elsewhere:
  [Content Keying and Git](./content-keying-and-git.md) for why a git blob OID and VAT's content key
  hash different preimages, [Resource Scanning and Object Caching](./resource-scanning-and-caching.md)
  for the two-lane cost model, and `packages/resources/src/cache-namespace.ts`'s module docstring for
  the two hand-maintained namespace discriminators that were tried and removed.
