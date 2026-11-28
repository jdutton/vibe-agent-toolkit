# Fact Extractors

**Status:** Accepted. Amended in the PR whose implementation proves a clause wrong; see
[How this ADR changes](#how-this-adr-changes).

The living list of hazards this design enforces or accepts is the
[hazard register](./fact-extractors-hazard-register.md). The store this document governs is described
in [Resource Projection](./resource-projection.md), whose target-state notes point back here.

## Context and goal

The goal is a **queryable repository**: a check or question about the tree is a SQL statement, fast enough
for every commit, over facts in a cached, integrity-checked **fact store**, filled by per-file
**extractors**.

**Scope.** The store guarantees answers faithful to extractor output; conformance and parity guard
extractors.

Vocabulary: an **extractor instance** turns one file's bytes into rows of declared tables; a **row set**
is one (content key, instance, variant)'s rows; the **extent** says where content
lives in one tree; a **resolve step** derives what SQL cannot; a **core
producer**, what needs git or a second lane.

## The shape: map and reduce

VAT judges a repository as a map and a reduce. A **map** runs once per file and turns that file into
facts. A **reduce** judges across files from those facts. Every fact VAT stores is the output of one
of them, keyed so that a warm run recomputes only what the change touched. The vocabulary above maps
onto it: an extractor instance is a map, a check or query is a SQL reduce, and a resolve step is a
reduce whose output is a relation. Each part below is marked **Built** (on main) or **Planned** (the
direction this record commits to, not yet true of the code). The order the planned parts are built
in is in the [roadmap](./roadmap.md#map-and-reduce-guards-as-maps-over-one-parse-and-reduces-over-the-facts).

### Map: per-file facts from one parse

- **One parse per file per kind.** A file is parsed once for each parse kind that a demanded map
  consumes, and every map of that kind runs on that one tree. Built as one parse per file per
  instance: the parse worker dispatches one job per instance kind (`parse-worker.ts`), and each
  instance parses the bytes it is routed. Planned: one parse per kind shared by every map of the
  kind, built-in and adopter.
- **A kind VAT does not parse.** A map may declare the `bytes` kind for a file kind VAT ships no
  parser for, and parse the bytes itself; it is then that kind's only parser, under the same rule of
  one parse per file per kind. Later, one such parser map may feed other maps of its kind, as VAT's
  own parse feeds the built-in maps. Planned.
- **Input.** A map receives the file in memory: its path, its bytes, VAT's parsed tree for its kind
  (none for `bytes`), its own parameters from config, and, for a TypeScript kind, VAT's own
  TypeScript instance beside the tree. Nothing else. It never reads a file, the environment or the
  clock, and it never imports TypeScript itself: the TypeScript module loads `node:fs` when it is
  evaluated, so a map that imported it would fail the import ban below.
- **Output.** A map declares its outputs, and the declaration is part of its identity. **Tables** are
  the default: strict columns, written as rows into the store at map time, once per changed file
  (Built: the row-set tier, [resource projection](./resource-projection.md#the-row-set-tier-shipped-for-the-data-and-ts-instances)).
  A **per-file document** (one JSON value, read by a code reduce, projected into SQL only for a run
  whose SQL reduce consumes it) is an option built only when a code reduce needs one (Planned; the
  blob tier's per-file facts are the built precedent). Either way the output is derived facts, never
  a copy of the file (I13).
- **Key.** A map's output for one file is keyed by the file's content identity (its git object ID,
  or VAT's content key off git; [Content Keying and Git](./content-keying-and-git.md)), the map's
  identity and variant, its parameters, and, for an adopter map, a digest of the map's code and its
  import closure (I2b). Built-in maps are VAT's code, so the cache namespace (the VAT version) is
  their code identity. Planned: parameters and the code digest as key columns for adopter maps.
- **Per-map caching.** For each file, the run finds which demanded maps have no stored output for
  its key, parses once per kind, and runs only those maps on the one tree. Changing one map's code or
  parameters misses only that map's rows; no built-in or other map's rows move. Built per instance
  (`rowSetCoverage`, `store-hydration.ts`); planned per map.
- **Built-in and adopter maps.** VAT's extractors (`data`, `ts`, the markdown blob facts) are maps
  VAT ships. An adopter map is a plugin, loaded only because config names it (I9, I11) and held to
  the purity guards below. A map is a reusable parser: named once, consumed by every reduce that
  names its tables. Planned: the adopter map contract.
- **Purity guards protect the cache, not the machine.** A hidden input (a file read, an environment
  variable, the clock) makes a stored row wrong for the next tree that shares the key. The guards
  exist only to keep caching correct; they are not a security sandbox, and adopter code keeps the
  user's rights (register: plugin trust). Planned, all from the first adopter map:
  - a static admission check over the map's import closure that refuses a built-in module import
    and any computed load (a non-literal `import()` or `require`), and refuses a module under
    gitignored build output;
  - an import ban, by loader hook, on `node:fs`, `node:child_process`, `node:net`,
    `node:worker_threads` and their kin, and `process.getBuiltinModule` and `process.binding`
    blocked inside the map job, so no built-in is reached without an import;
  - an empty, frozen environment and no working-directory assumption;
  - a determinism conformance run: the map twice, in a different order and process, compared;
  - an output size cap relative to the source (I13);
  - a seeded backstop that counts `node:fs` calls at the boundary during map jobs and must read
    zero, in the pattern of `work-counters-validate-edit.system.test.ts`.

  Determinism conformance cannot see a hidden file read that answers the same both times; the import
  ban is the guard for that, and conformance catches only nondeterminism. Later and optional: a
  process fence (a child process under Node's permission model, reads allowed only of the map's
  code), needed only if VAT ever loads maps the adopter did not write. The parse pool is worker
  threads (`parse-pool.ts`), and the permission model is process-wide, so it cannot fence one thread.

### Reduce: judging across files

- **SQL reduce.** A statement over relations: today's checks (`vat resources check`) and queries
  (`vat resources query`). Built.
- **Code reduce.** Adopter code that declares named SQL inputs over any relation (map tables, the
  resolved import graph, `data__*`, `workspace_*`) and returns findings in the check finding format,
  so a rule whose judge is a worklist or a fixed point SQL says badly is still one reduce. It loads
  only because config names it, like a map. Caching its findings is optional at first: when built,
  its key is the reduce's code digest plus the identities of its inputs (the map row keys and stored
  reduce digests it read), and a match replays its findings. Planned.
- **Stored reduce.** A derived relation computed from many files and stored under the digest of
  everything the computation read. Planned; the first two are the TypeScript resolve step
  (`ts-resolve-step.ts`, subject: one demanded config) and the tsconfig step (`tsconfig-step.ts`).
  - **Read capture by construction.** A subject's computation has one input handle: a recording
    object with no reference to the run's reader, the store or the output maps. Every answer it
    gives (a content read, an existence probe, a directory listing, a realpath, an output-map lookup)
    is recorded as path, call and the answer's identity (an object ID, or absence) before it is
    returned. A boundary lint rule, in the shape of `local/fact-store-access-boundary`, holds the
    computation's modules to that handle alone, so a read that bypasses the recorder cannot compile;
    a planted bypass that must turn a differential red stays as evidence (I12). The recorder knows
    nothing of TypeScript, so it is reusable as a library by any computation that runs on an
    in-memory host. The tsconfig parse already records every host call to drive its waves
    (`RecordingHost`, `tsconfig-parse.ts`).
  - **Storing and serving.** The output is stored under (reduce identity, subject, digest of the read
    set). A warm run re-hashes each stored read set against this tree's object IDs, serves the output
    on a match, and recomputes only the subjects whose reads changed.
  - **What the digest covers.** Every path read with its object ID; every existence probe with its
    answer, kept apart from content so a file only probed does not depend on its bytes; every failed
    lookup; of a `package.json`, only the fields resolution reads; each output-map lookup; the
    config's parsed options; and the configs of its reference closure. The vendored TypeScript is
    covered by the cache namespace.
  - **What is recomputed every run.** Answers that belong to no subject, such as the root-level
    TypeScript version-skew condition (`versionSkewRows`), are cheap and are never stored.
  - **Failure direction.** A changed read is a recompute, never a stale answer, provided I12 holds.

### Demand: nothing runs that no reduce names

Demand flows backward from the reduces a run declares. A SQL reduce demands the relations it names,
read off its tokens (`relationsNamedBy`, `statement-relations.ts`); a code reduce names the maps and
relations it consumes. A map runs, and a stored reduce is validated or computed, only when some
declared reduce names its table or its name. One that nobody names never loads, never runs and
writes nothing. Built for the built-in instances and resolve steps (`rowSetDemandOf`,
`data-stage.ts`): an instance no statement demands is neither routed nor extracted, a run that names
only `data__*` relations loads no TypeScript, and a run that names no row-set relation reads, decodes,
extracts and writes no row set (the `rowSet.*` work counters stay zero). Planned: the same rule for
adopter maps, code reduces and stored reduces, each held by work counters.

### The store and the run database

- **The store** is one SQLite file in the cache directory, holding one tier per kind of fact: the
  blob tier (per-file markdown facts), the harness tier, the row-set tier (per-file map tables), and
  the extents; the blob and row-set tiers each have their own ledger, budget and eviction. Built.
  Planned: a stored-reduce tier beside them, immutable per key and evicted by its own ledger like the
  row-set tier, its shape covered by the store's shape digest.
- **The run database** is in memory and rebuilt every run with only the relations the run's
  statements name. Map tables reach it by a copy inside SQLite: the store is attached read-only and
  each named table is filled by `INSERT ... SELECT` for this tree's keys (`copyStoredRelation`,
  `run-database.ts`). Built. Derived relations are computed into it every run that names them.
  Built; planned: served from the stored-reduce tier.
- **SQL over map output, cheapest first.** A copy (built; on an adopter monorepo 140,164 resolved
  rows copied in 0.07 s, so the copy is not the bottleneck at that scale); a no-copy mount of views
  over the attached store filtered to this tree's keys (planned option, worth a probe since it would
  also cut the warm copy floor); `json_each` over documents, which re-parses every run and so suits
  only small or rare data.
- **Costs.** An expensive map pays at map time, once per changed file, never per run. Large outputs
  cost store size, governed by the ledger and eviction. Per-run cost is what the reduces read.

### Three cache grains, one mechanism

Record what a computation read, and key its result on that read set.

| Grain | Key | Holds | Who builds it |
|---|---|---|---|
| Per-file map | content identity + map identity + parameters + map code digest | syntax facts and same-file data flow | VAT: built for the built-in instances; planned for adopter maps |
| Per-subject stored reduce | the recorded read set of one subject over git content | derived relations: the resolved import graph, the tsconfig relations | VAT: planned |
| Per-program checker memo | the recorded read set of one type-checked program, build output included | a type checker's judgement per program | the adopter, with VAT's recorder as a library |
| Whole-computation memo | the recorded read set of a whole run (modules loaded plus every read) | guards that run code | the adopter, with VAT's recorder as a library |

The last two are outside VAT's stored facts by ruling: TypeScript facts cover git content only, and a
checker's program reads gitignored build output, as does a guard that runs built code. VAT's part is
the generic recorder, reusable by an adopter's own memo.

**Outside every grain: non-file inputs.** The network, the clock, git history (a merge base, a log),
and the environment are not reads of the tree. A computation that depends on one must declare it as a
key input, or it is uncacheable and runs every time (I2).

### Evidence: stored resolution on an adopter monorepo

A throwaway prototype stored the TypeScript resolve step's answers per demanded config under the
digest of its recorded reads, on an adopter monorepo with 386 demanded configs (about 140,000 target
rows), and replayed the adopter's own commits against it (measured 2026-11-28; a hand-rolled probe,
so the lab re-measures it when the tier is built):

- **Correctness.** Eight real commits applied: no config whose answer changed was missed. Most
  over-invalidation came from `package.json` edits to fields resolution never reads.
- **Warm speed.** A warm check naming the graph: 17.9 s resolving each run, 7.4 s serving stored
  answers, 5.0 s naming no graph at all, which is VAT's fixed warm cost for that check run.
  Re-hashing every read set (51,450 recorded reads across 386 configs) took about 0.2 s per run.
- **Edit blast radius**, over the last 50 commits: median 5 of 386 configs re-resolved (1.3 s), p90
  20 (2.5 s), max 53 (2.9 s), against 10.4 s for a full resolve. Fan-in is the risk: the shared
  `tsconfig.base.json` is read by 380 of 386 configs, so an edit to it costs nearly a full resolve
  (none of the 50 commits touched it).
- **Size.** The prototype's store was 53.6 MB, of which 21.5 MB was read sets stored as crude text.
- **No-use tax.** With no statement naming the graph, no resolve counter ran and nothing was written.

### What VAT deliberately does not do

- **Store raw file text.** No table or document holds a file's text or lines. A map emits derived
  facts; a later fact may say where files of a kind are, never copy them (I13).
- **Type-checker semantics in stored facts.** Facts come from per-file syntax and module resolution
  over git content. A type checker's answer depends on build output that is gitignored and so is not
  git content (settled: TypeScript facts come from per-file syntax). Per-program checker memos and
  whole-guard memos are the adopter's (the grain table above).
- **Parse a file twice for one kind.** A richer fact later comes from a parse level: the level joins
  the row-set key, a richer level serves a plainer demand, and raising it re-parses each file once.
  Planned only when a built-in fact gets expensive.

### Rejected alternatives

- **Demand by parsing WHERE clauses** to run a map over fewer files. Unreliable; demand is by
  relation or map name only.
- **A second parse of one kind** for a richer fact or for an adopter map. One parse per file per kind;
  a richer fact is a parse level, and a kind VAT does not parse has exactly one parser map.
- **Raw text tables**, so a reduce can regex a file. They bypass the no-raw-text rule and make the
  store a copy of the repository.
- **A security sandbox for maps** (`vm`, which is not a boundary; ShadowRealm, not stable;
  `isolated-vm`, a native dependency; QuickJS or WASM, which would need the tree serialized at a cost
  above the parse). The threat is an honest hidden input, which the purity guards close.
- **A native query engine** (DuckDB over JSON or Parquet). Fast for large scans, but a native
  dependency and a second engine; VAT ships no native binaries.

## Priorities, ranked for any unanticipated trade-off

- **P1. No wrong answer at exit 0 from any hazard in the [register](./fact-extractors-hazard-register.md)** (I0, I1). Each hazard is *enforced* or *accepted* with its bound; a new one joins the register, never blocking the design. A refusal is always acceptable and names its cause and clearing command; a rising refusal rate is a defect.
- **P2. The warm loop is the product:** many fast questions at a cost scaling with the change (I10).
- **P3. Explainable.** Every miss, refusal and answer, from the run's record alone.
- **P4. Built-ins first, plugin generality second.** The plugin contract grows only when a real second extractor needs it. *Amended 2026-11-28:* that need is here: an adopter's slow guards decompose into per-file maps and a reduce, so the adopter map contract is built next, proven on one guard-shaped map ([map and reduce](#the-shape-map-and-reduce)); built-ins still come first in that each built-in fact VAT ships is a map like any other. The query surface is the adopter contract (rejected: aliasing a renamed column); pre-1.0 its breaks are batched, each with a rename map.
- **P5. Cold-run speed and store size come last.** They stay bounded.

Methods:

- **Simple.** A mechanism is explainable by one invariant and provable red; of two that hold it, take the one with less state.
- **Measure first.** No warm-path mechanism ships without a lab record of the cost it removes.

## Invariants

Every enforcer is proved red on a seeded violation and lands with the step making its invariant
true.

**I0. Cache transparency.** For the same tree, warm, cold, partially evicted and store-off runs give
identical answers, or one of them refuses. *Fails:* the cache moves the answer. *Enforcer:* a
differential run over a corpus, with seeded mutations.

**I1. Honest answers.** A query or check answers only from facts current for the tree it names, never
another tree or root, or refuses with a code. Absent facts are never read as zero or empty, except
rows a per-kind `accept: [defective]` admits, which `bound` records. *Fails:* a
green check over facts never there. *Enforcer:* a code-owned absence-cause enumeration, a
required field of I3's "absent" result, maps each cause to a refusal code; I0 seeds each cause, both
ways; a containment regression shows a statement counts only its own tree.

**I2. One keying rule: a key covers its observed inputs.** Every stored key (extent, row set,
memo) covers bytes, code, config, options, declared inputs and
runtime (node, v8, unicode, icu, platform, arch); a child process's inputs as declared inputs, or the
artifact is uncacheable; exempt: the plugin conformance record's runtime tuple
([register](./fact-extractors-hazard-register.md)). *Fails:* a hit served after an input moved.
*Enforcer:* an observed-inputs instrument shows every input is in the key or the
stored trace; moving each input class alone must miss.

- **I2a. Content is the bytes used.** The content key hashes the working-tree bytes alone: no parser kind, path, origin, commit, git OID or cleaned blob. Every byte a producer or stratum consumes is re-hashed at use; a mismatch refuses the pair and writes nothing. A stat-tuple match is trusted only under git's racy rule. *Fails:* rows filed under bytes other than those read. *Enforcer:* a planning-to-use race test; a stat-seam re-hash test. *Amended 2026-11-19, and 2026-11-24 for snapshot members keyed by object id; see [Amendment 2026-11-19](#amendment-2026-11-19-content-identity-per-source).*
- **I2b. Code identity is the code that runs:** the closure loaded from a phase's entry modules, lazy imports included, hashed from compiled source, plus the runtime tuple; never the host's whole closure, a lockfile or a version. A warm hit validates it without importing. *Fails:* rows keyed under code that did not make them, or a rebuild missing everything. *Enforcer:* code edits, both ways: code that runs misses, code that does not run never does.

**I3. One answer to "is this pair present".** One per-pair answer for every consumer: statements,
strata, resolve, the registry and non-git lanes. *Fails:* the gap
I1 forbids. *Enforcer:* one predicate per tier: for the blob tier, the `blobFactsReader` answer,
which stored admission and the checks gate both ask (`storedComputeBy` in `stored-admission.ts`),
and which `uncoveredContentKeys` (`store-hydration.ts`) applies for the projection hit
(`readCachedProjection` in `merge.ts`) and the derivation's reuse read (`storedBlobTier`, called
from `storedTierReads` in `stored-reads.ts`); for the harness tier, `harnessUnsettledKeys`; for
the row-set tier, `rowSetCoverage` (`store-hydration.ts`) over head rows, its argument typed as the
head tables only, and the row-set writer contract; `projection-tier-reuse.integration.test.ts` holds the reuse read to the same answer
for a partly covered key; `store-concurrency.integration.test.ts` shows no reader half a replaced
extent; the blob writer contract (`resources/testing`, run against every store) replaces what was
uncovered at read or evicted since. `local/fact-store-access-boundary` holds every read and write of
the port's stored facts to the run's one reader (`stored-reads.ts`), an exact same-named forward
aside, and keeps the resources testing helpers out of every module but tests. *Not enforced:* that
no module writes a predicate of its own; the rule matches the six member names by spelling, so a
member reached through a variable (`store[name]`) passes, and it does not cover `attachedTo` (the
query lane's copy, which reads inside SQLite for the keys a hit admitted);
the `projection-sqlite-import-boundary` check (`vibe-agent-toolkit.config.yaml`) limits only which files import the backend, by
specifier and by what TypeScript resolves a reference to (its resolved-target arm reads `ts_import_targets`, so a `paths` alias
into the backend is a finding, and every run of the check pays the tsconfig worker and the main-thread resolution); and no
run-time check throws on an undeclared read.

**I4. One answer to "which extractors read this path".** Every lane gets the same (instance, variant)
set for a path. Which instances read a path is an extent fact, never a column of the `row_set_keys`
ledger; the variant is a key column; `mime` enters only through those two. Routing is static, a
pure function of the path and the config: a resolve step reads only statically routed pairs, under
their routed variant, and nothing a reader asks for routes a path (rejected: reader-driven routing,
which would make a pair's facts depend on which step ran). *Fails:* lanes disagree on a file's facts. *Enforcer:* `projection/router.ts` is the one router
module: only it composes the MIME tables and defines the data and ts routing (`dataRoutingFor`,
`dataRouteFor`, `tsRoutingFor`, `tsRouteDecision`) (`dev-tools/test/parser-kind-router-boundary.test.ts`), and
every lane that routes through it routes a re-typed fixture alike
(`resources/test/projection-mime-routing-sites.test.ts`). A kind a contract fixes (a `SKILL.md`, a
frontmatter block) is the router's `MARKDOWN_BY_CONTRACT`. The parser-kind decisions still made
outside the router, by extension or by a literal kind, are listed and recorded as a known defect
([parser-kind decisions outside the router](../contributing/known-defects.md#parser-kind-decisions-outside-the-router)).
`dev-tools/test/parser-kind-decisions.test.ts` holds three counted lists both ways: the files holding
a kind literal, the files using `MARKDOWN_BY_CONTRACT`, and the files holding a parser-routed
extension literal; it refuses an aliased or re-bound `MARKDOWN_BY_CONTRACT`, so no use escapes the count.

**I5. Pure producers.** Extract is a pure function of (bytes, options, declared inputs). Resolve is pure over its declared reads and sources. *Fails:*
rows unlike their key, shared across trees. *Enforcer:* the conformance suite fails a set of impure
extractors and gates every built-in; plugins per the [register](./fact-extractors-hazard-register.md).
The tsconfig resolve step's declared sources are its declared reads (the `json` pair of every `package.json`
the run holds outside `node_modules`, the `jsonc` pair of every demanded config, of each `references` target and of each
`extends` target a config already read names), the vendored TypeScript module and its version, and
the run's one git snapshot through the membership function the crawl uses (`gitContentMembers`).
It reads no disk input: the parser's host answers from that listing alone.
The TypeScript resolve step's declared sources are its declared reads (the `ts` pair of every routed TypeScript or
JavaScript file, the `json` pair of every git-content `package.json` outside `node_modules`, and the pair of any reached
file not routed as `ts`, so its absence comes from the handle), the vendored TypeScript module (its identity the VAT
version), the tsconfig step's parsed configs and the workspace link table built from the workspace step's rows, and the
run's one git snapshot through the membership function. It reads no disk input: its host is a virtual isolated install
built from that listing, the link table and the output map.
*Amended 2026-11-28 (planned):* a stored reduce is pure over its recorded reads, a subset of its declared
reads: its stored output may be served for any tree on which every recorded read answers the same (I12). An adopter
map is a pure function of (bytes, parsed tree, its config parameters, its code); its purity guards are in
[map and reduce](#map-per-file-facts-from-one-parse).

**Per-file purity (owner ruling 2026-11-25).** A file's parse depends only on its contents and the VAT config, which fixes its parser route (and, for an adopter map, the map's code, which its key carries; amended 2026-11-28). Nothing else a run observes may reach a per-file row. The multi-file layer is a pure function of the manifest, the per-file rows and a closed list of per-run observations: stat results, realpath and link resolution, ignore-oracle verdicts, untracked listings, config and schemas. *Enforcer:* in the `vat validate` parent process on a one-file warm miss, no member is read a second time and no path under the project's parent directory is read beyond the members, the config, its schemas and the ignore files, counted per path at the `node:fs` boundary (`work-counters-validate-edit.system.test.ts`, proved red by a seeded read of each link target in `resolveLinkEntry`). *Not enforced:* reads of files outside that directory, environment and clock observations, the skill and audit link resolvers, and reads in child processes.

**I6. Only key-determined outcomes persist.** A row set is stored whole or not at all, an outcome only
if the key preimage plus the recorded limit determine it, so time, heap, stack-depth
and recursion outcomes, and a parse worker's death, stay per run. A success replaces a stored failure and may be
served under a limit tighter than its own. *Fails:* a timeout on a loaded box
becomes a permanent blank. *Enforcer:* a kill mid-write leaves no partial row set; a seeded per-run
timeout leaves no stored outcome; a seeded success replaces a stored failure.

**I7. One consistent view per answer.** No concurrency hazard makes a run read stored facts as absent or
mixed; each is a [register](./fact-extractors-hazard-register.md) row. *Fails:* parallel checks answer from half of two states.
*Enforcer:* one two-process test per row.

**I8. Termination.** Every run ends with an answer or a refusal within its limit. *Fails:* a never-returning check blocks a commit. *Enforcer:* one stop-at-limit
fixture per blocking class, every wait, child process and handshake included; where the class is
stopped by killing a thread, the fixture proves the thread is gone.

**I9. Trust is explicit.** A plugin loads only because config names it (rejected: auto-discovery). *Fails:* unchosen code runs. *Enforcer:* an installed but
unnamed extractor is never imported. The vendored TypeScript loads only when a statement demands a relation that needs
it: in the parse worker for the `tsconfig_*` family's config parse (which a resolved import graph relation also
demands), and on the main thread only for the resolved import graph (`ts_import_targets`, `ts_program_files`,
`ts_import_conditions`), where it runs resolution and the parse of stand-ins built from a closed template set, never a
document's bytes (`module-load-budget.integration.test.ts`, `ts-thread-hook.integration.test.ts`).
*Amended 2026-11-28 (planned):* adopter maps and code reduces load the same way, only because config names
them, and only when a declared reduce demands them. A stored reduce served whole from the store loads
no TypeScript; only a subject whose read set changed does.

**I10. The warm path is bounded by the change, plus the rows the statements read.** A warm unchanged run
extracts only pairs with no stored outcome servable under its limit (each counted and named) and writes only the lease
plus one claim per such pair before the answer; a one-file edit extracts only that file's routed pairs. Any other
cost not scaling with the change, decoding a row outside the answer included, is a counted
[register](./fact-extractors-hazard-register.md) row. *Fails:* every check pays for the whole repository. *Enforcer:* deterministic work
counters, store writes included; for uncounted sites, the lab's N vs 2N relative-time scaling of the
warm unchanged path against an interleaved control, per phase: time growing with N beyond its own counter's slope is red
(seed: an uncounted loop inside the extent phase).
*Amended 2026-11-28 (planned):* the derived relations a statement names (the tsconfig relations and the resolved
import graph) are recomputed whole on every run today, an accepted, counted register row. As stored reduces they come
under this invariant: a warm run validates every stored read set and recomputes only the subjects whose reads changed,
and a run that names none of them validates nothing.

**I11. One contract.** Every parser, built-in or plugin, reaches the store only through the extractor
contract; the old path is deleted (rejected: a markdown path beside it). *Fails:* a second path the
contract never exercises. *Enforcer:* an import-boundary lint confining non-literal `import()` and `require` (literal lazy
imports allowed) to the registry module, its
allowlist asserted both ways; the loadable set is exactly the built-ins plus config-named
manifests. I11 holds per parser as each one migrates; a parser not yet migrated keeps its current
path until its migration deletes it. The `data` instance's parsers are loaded only in the parse
worker: `jsonc-parser` by a literal `createRequire` in `data-extractor.ts`, and `yaml` through
`data-yaml.ts`, whose one importer is `data-extractor.ts`. VAT's vendored TypeScript
(`resources`' `vendor/typescript.cjs`) is loaded only by the literal `import()` inside its loader,
`vendored-typescript.ts`, whose three importers are the tsconfig parse job (`projection/tsconfig-parse.ts`)
and the `ts` extraction job (`projection/ts-extractor.ts`), each imported only by `parser-loader.ts`, and the
TypeScript resolve step (`projection/ts-resolve-step.ts`), the one main-thread importer, imported only by
`data-stage.ts`; the step's other modules take TypeScript as a parameter and import no file-system module.
The `ts` job's two walks, `ts-import-rows.ts` and `ts-export-rows.ts`, are imported only by the
extractor (and the export walk reads the import walk); the npm `typescript` is a parser library no VAT
parse path imports.
All are held by `dev-tools/test/parser-import-boundary.test.ts`.
*Amended 2026-11-28 (planned):* the extractor contract is the map contract. A built-in instance and an
adopter map reach the store through it alike, and a map runs on the one parse VAT made of the file,
never a parse of its own, except a map that declares a kind VAT does not parse and is that kind's only parser.

**I12. A stored reduce records every read.** Every input a stored reduce's computation observes goes
through its host's recorder and enters the read set its output is keyed by: content reads, existence
probes, directory listings, realpath answers and output-map lookups, each with the answer's identity.
*Fails:* a read outside the recorder changes, the read set still matches, and a stale answer is
served at exit 0. *Enforcer (planned):* by construction, the computation's only input handle is the
recording object, which holds no reference to the run's reader, the store or the output maps, and a
boundary lint rule holds the computation's modules to it; as evidence, a planted read that bypasses
the recorder must turn a differential of stored against cold answers red, and that differential runs
after edits, renames, adds, deletes and changes to `package.json`, tsconfig files and `exports`.

**I13. Map output is derived facts, bounded.** A map's stored output is facts derived from the file,
never the file's text or lines, and its size is capped relative to the source. *Fails:* the store
becomes a copy of the repository, and the no-raw-text rule is bypassed through a map. *Enforcer
(planned):* the output size cap, refused at map time, and the determinism conformance run. A hidden
file read that answers the same on both conformance runs is invisible to conformance; the map import
ban and its admission check guard that.

## Hazard register

The register lives in its own document, [Fact Extractors — Hazard Register](./fact-extractors-hazard-register.md):
every hazard the store enforces or accepts, with its status and its enforcer kind or bound.

## Settled decisions

- **Relation naming.** A relation name is the `__` join of instance and table, parts free of `__`; core relations have none. Every relation with a `path` column carries `root`, derived from the schema. Names are lowercase identifiers (columns may be camelCase); the joined name is unique after casefolding; no part has a leading or trailing `_`; reserved names are derived, never hand-kept. Rejected: per-extractor schemes.
- **One diagnostic vocabulary:** one registered code family, dispatched on. Rejected: per-step code tables.
- **A row set's key is columns, not a hash: `(contentKey, instance, variant)`** in the `row_set_keys` ledger and in every row-set table (each table belongs to one instance, so its rows carry `blob` and `variant`). Each later preimage input (extractor and contract code identity, options beyond the variant, declared inputs, the runtime tuple) joins as a further key column, which moves the store's shape digest. Routing enters only as I4 says. Rejected: path, root, commit, tree hash and limits; one key hashed over the whole preimage (content, extractor and contract identity, options, declared inputs, schema digest, runtime), which hides what a key covers and gives the ledger nothing to look up by its parts.
- **A stored failure is keyed by its row set's key plus its limit, served only under it or a tighter one.** Rejected: keying failures like successes. Not built: only successes are stored (I6).
- **No opt-in turns a refused pair into an answer;** `accept` admits `defective` only. Rejected: `accept: [refused]` (P1). `resources.validation` `allow` and `severity` govern only how a refused file is REPORTED: they may clear its finding, so a run exits 0 without it, but its pair never becomes facts, and packaging refuses every refused file it reaches, allowed or not.
- **One file feeds several extractors, and each pair fails alone.** Rejected: one parser per kind.
- **The manifest is static, checked before code loads, compatible by a digest of the contract's shape plus the contract module's source closure, no runtime tuple.** The contract module's runtime imports stay inside the contract package. Rejected: a version field, a peer range or a deprecation shim.
- **Cross-file facts come from SQL; resolve is the escape hatch; relations needing git are core producers.** Rejected: everything as resolve. *Amended 2026-11-28:* cross-file judging is a reduce: a SQL reduce first, a code reduce over named SQL inputs where SQL says a rule badly, and a stored reduce (a resolve step whose output is stored under its recorded read set) for a derived relation too costly to recompute each run. Was: the resolve step as the only non-SQL route, always recomputed. Rejected: a code reduce that reads files or the store directly rather than named SQL inputs, which would give it inputs demand cannot see and a cache key cannot cover.
- **git runs with the operator's config; the extent key is git's answer.** The extent key is git's dirty-corrected tree hash and content keys hash the bytes read, so a config, ignore or attributes change that moves membership misses. Content normalized beneath an unchanged tree hash is an open hole until the stat memo lands ([register](./fact-extractors-hazard-register.md)). Every call through `runGit` scrubs git's redirect env and turns its pathspec env off; the spawns vibe-validate's tree snapshot makes are an accepted register row, requested of vibe-validate. Rejected: pinning git, which drops the operator's config. *Amended 2026-11-19: normalization beneath an unchanged tree hash is outside what VAT supports; see [Amendment 2026-11-19](#amendment-2026-11-19-content-identity-per-source).*
- **A row set's id, `(contentKey, instance, variant)`, is the one identity of a per-file fact and the unit of eviction:** one `row_set_keys` ledger row per row set, and eviction removes the row set from every table of its instance with its ledger row, in one transaction. Rejected: a per-extent presence summary.
- **The cache namespace's end state is exactly a shape digest of the core and store-protocol tables plus the store-protocol implementation's code identity.** Rejected: a namespace keyed on all code identity. Row sets follow the namespace rule until I2b: their key carries no code identity yet, so an extractor change within one VAT version is served the old rows until the cache is cleared. Until every stored tier carries code identity, the namespace is the VAT version and nothing else, in a dev checkout as in an installed build: within one version no code, dependency or skill-text declaration change invalidates the cache, and a developer clears it (`vat cache clear`) when they want it cold. Rejected (owner ruling 2026-11-25, cache invalidation kept simple): a dev namespace digesting the checkout path, the parse-facts shape and the skill-text declaration (`skillTextDeclarationDigest`), and a namespace digesting the resolved dependency versions, which separated what a developer can clear and grew the namespace's inputs past the version. *Amended 2026-11-28 (planned):* an adopter map's code changes without a VAT version, so its row sets carry a digest of the map's code and import closure as a key column (I2b realized for that map), and changing one map misses only that map's rows; built-in maps keep the namespace rule. Rejected: folding adopter map code into the namespace, which would let one adopter map's edit invalidate every row of every map.
- **Each run gets its own database: only the needed relations, rows restricted to the bound tree's extent; an unhydrated relation does not exist there,** so a statement reaching it refuses. With a store open, the row-set tables a statement names are served write then copy: the data stage first writes every row set it extracted, then each named table is copied inside SQLite for every routed `facts` pair, matched on `(blob, variant)` as a pair, with the `row_set_keys` ledger checked in the copy's transaction. With no store, they are hydrated from the run's own rows. One relation never mixes the two in one attempt. Rejected: an empty schema per relation in the answering database (allowed in a planning database that never answers); an authorizer, which cannot gate rows; TEMP views (I7); hydrating a row-set table's rows into JS on a hit, which decodes rows no in-process consumer reads.
- **Extent derivation is full: every extent row is derived from the current tree's manifest, the per-file facts its content keys name, and the multi-file layer recomputed from those rows.** Per-file facts are reused from the store by content key, so a miss reads and extracts only the files whose key the store does not cover; nothing is copied forward from an extent of another tree. Rejected: copying any extent row forward from a stored extent, and patching a stored extent by a diff against another tree; either needs a design that passes a blind review against submodules, ignored territory, `.gitignore` edits, non-local contributors, collected base trees and diff/read races. Rejected: re-deriving on every miss the per-file facts the store holds, which made a one-file edit cost a whole-tree extraction (was: extent derivation full until the incremental extent lands, any delta rejected before then; reuse by content key is not a delta, since no extent row survives from another tree).
- **One reader of the store per run, and no stored row decoded twice in a process.** Every population and lens of a run reads and writes the store through the run's one reader (`PopulationRun.stored`, `stored-reads.ts`); no other module reaches the port's `readBlobFacts`, `readExtent`, `readRowSets`, `writeBlobFacts`, `writeExtent` or `writeRowSets` (`local/fact-store-access-boundary`, its exemptions held both ways against the tree). The reader holds what it read of each content key per table (per reference form of `blob_references`; the two harness tables as one unit), and of each row set per table, each from one read: a later request reads only what it does not hold, with the key's ledger presence (`FactStore.readBlobFacts`'s and `FactStore.readRowSets`'s required `present`) in the same transaction, and a key or row set found absent is forgotten whole and answered uncovered. A row-set read always includes its instance's head table, which coverage reads; a later read of another table (the nodes `data__values` is built from) is an extending read. So no caller guesses its widest request up front: the query lane reads the AST forms, and a populating lens after it reads only the lexical ones. A tree is held from one read, and a wider extent request reads it again whole and counts as a repeat, since extent rows are not immutable: the claude-context lane asks first for the whole extent for its import roots. A row decoded again from one store file while a store on it is open counts `store.rows.decoded.repeated` (a ledger in the projection-sqlite store module, one per file, shared by every open connection to it and dropped at the last close), asserted zero in every arm of the `vat validate` system tests, clean and edited, parent and checks child, and in the warm claude-context arms (`vat claude context`, and `vat resources query` running the claude-context lens). The ledger is kept only while something reads the counts (`workCountsObserved`: the counts dump, an in-process read, a test reset), so a production run pays nothing for it. Rejected: memoizing the store's reads beneath a second reader, which hides a second path rather than deleting it. The query lane's copy attaches the store through the port's required `attachedTo` (its target typed by what an attach uses, `StoreAttachTarget`, so the port names no SQLite module): every wrapper of the port forwards it or does not compile, and a test double with no database file refuses it. Rejected: refusing a wrapper at run time (`instanceof` on the backend's class), which compiled a wrapper that dropped the copy and failed only when a hit ran. *Not covered:* the parent and its checks child are separate processes, so the same rows decoded once in each are not a repeat (a tracked cost, `known-defects.md`); the query lane's child decodes no lexical reference and copies them inside SQLite instead.
- **TypeScript facts come from per-file syntax.** Rejected: a per-tsconfig Program. The syntax is parsed by TypeScript's `createSourceFile` from a copy of `lib/typescript.js` (the 6.0.x line) vendored as a generated CommonJS file in `resources` and loaded only through `vendored-typescript.ts`, so the parser's identity is the VAT version. Each file is parsed under a fixed name per variant, so no stored fact depends on a path. The same copy parses tsconfig files (in the parse worker) and resolves modules: one TypeScript. Module-resolution inputs come from TypeScript's config parser (`parseJsonConfigFileContent`, `matchFiles`) over git content, never a Program.
- **Routability is a traversal rule in `resources`:** the link walker follows links only out of matching members. Rejected: membership or routing making a file traversable.
- **Store off is one flag/env pair.** Rejected: a second control.
- **The store is single-host; liveness is judged by process.** A foreign or unreadable lease means alive; a move or restore clears leases. Rejected: wall-clock leases.
- **CI gates on work counters; time is compared relatively.** Rejected: millisecond ceilings.
- **An instance named in `resources.extractors` that examined nothing is an error (`CONFIG_INVALID`, a command refusal before any statement runs), with a per-instance `allowEmpty`. "Examined" counts its statically routed paths in the bound extent, from the extent unhydrated, on every run that demands the instance** (a statement names one of its relations). Rejected: a warning for an instance that routes nothing; checking the instance's emptiness on every run, which makes a run that names no data relation pay for routing it never uses. An `include` glob that matches no path it could route (a `.json`, `.jsonc`, `.yaml` or `.yml` file outside `node_modules`) while the instance routes other paths is a `DATA_INCLUDE_GLOB_INERT` warning naming the glob, even when the defaults route the others, and `allowEmpty` excuses it too. Amended from `CONFIG_INVALID`: an adopter's fixture tree, built for one check, lacked a file another check's glob routes, and refusing every statement made the tree unqueryable while every other routed file could answer. `vat resources check` reports the warning on every run, whatever its statements name: a match of each glob against the realized paths it already holds, with no file read; `vat resources query`, which reports no finding of its own, writes it to stderr only when its statement names a relation of the instance.
- **A data defect in routed input fails the run, as one finding per file.** Every relation of the instance answers from the pairs that have rows, and each `defective` or `refused` pair is one `DATA_FILE_NO_ROWS` error finding at its path, naming its state, code and remedy, in every `query` or `check` run that names a relation of the instance or a relation a resolve step derives from it (`workspace_*`, `tsconfig_*`); the finding fails the run, and every other check keeps its own findings. A pair is `defective` when the bytes or the file decide the failure and `refused` when this run decided it, as [the pair codes](../validation-codes.md#data-instance-codes) define each state and list which code is which; neither is stored, so a refused pair is retried next run, and it fails the run too, because the run could not read it and its green would not cover it. `data__routes` lists every pair's state and code. A resolve step's consumed set is its declared reads: a declared pair with no rows is the step's own rule to settle (the workspace step marks a member's row with a condition and refuses its relations for a root input), never read as absent data. Reversed by owner ruling: this decision first refused every statement naming a data relation while any routed pair had no rows (`INPUT_UNREADABLE`, or `RUN_INCOMPLETE`). One broken file then blinded every data check in the repo, including checks over files it has nothing to do with; the loudness now lives in that file's own finding instead. Rejected: a warning (I1), which lets a broken file pass; counting only the pairs a statement's rows happen to reach, which a statement cannot know before it runs.

**Reopening:** only a lab record or a new invariant violation, never preference.

## Non-goals

Sharing a store across machine kinds (for example a Windows runner and an Ubuntu runner); replay of
past trees. Restoring a store onto another machine of the same kind is in scope. *Amended
2026-11-19; was "Cross-host or container-shared stores"; see
[Amendment 2026-11-19](#amendment-2026-11-19-content-identity-per-source).*

## Deferred

P3 governs only detail beyond the bound row sets; limit defaults come from the lab (Measure), the parse pool's recorded in [Parse Limits](./fact-extractors-limits.md) and the extractors' still open; an off-Linux network-fs probe; storing key-determined limit outcomes (the output and input caps) under their limit, until which they are per run like the rest ([register](./fact-extractors-hazard-register.md): `Cost: key-determined parse-limit breaches`); supervising the parse pool off the main thread, until which the heap sampler and the wall-clock timer run on the parent's event loop and a parent blocked past the stall-to-crash window lets V8 stop a worker first (register: the process-wide heap flag row); serving a population's held pairs from the store around a refused one, until which one refusal re-derives the whole population every run while it persists, counted and named as `store miss: N refused pair(s)` ([register](./fact-extractors-hazard-register.md): `A check or query answers at exit 0 over a corpus missing a file`, its store-hit clause).

## Amendment 2026-11-19: content identity per source

The governing text is
[Content Keying and Git: Decision](./content-keying-and-git.md#decision-content-identity-is-per-source).
This ADR changes as follows; each old choice becomes a rejected alternative.

- **I2a, content key.** Was (before 2026-11-19): the content key hashes the working-tree bytes
  alone, never a git OID or cleaned blob, and every consumed byte is re-hashed at use. Was
  (2026-11-19): a file git holds (tracked, unmodified since the index) is identified by its git blob
  object id, any other file by VAT's content key. Now (2026-11-24, build lanes amended 2026-11-26):
  in a cached validation run whose tree git keyed, a **snapshot member** is keyed by the object id its repository's dirty-corrected snapshot reports,
  of kind `git-sha1` or `git-sha256` by the repository's object format, and its bytes are read from
  that repository's object store by that id, never from disk. A snapshot member is every regular-file
  path (`100644`, `100755`) the snapshot lists inside the root the store keys, tracked or untracked
  and not ignored (`git add --all` stages an untracked file no ignore rule covers), except an absent
  skip-worktree entry and a path the key reads as a Git LFS pointer; those, a file outside the run's
  root even when the snapshot lists it, and every other file the run reads, are keyed by SHA-256 of
  the bytes read from disk (kind `sha256`). On a git older than 2.45 a partial clone has no members,
  so a read can never lazy-fetch: every file is keyed from disk, with the
  `VAT_GIT_MEMBERS_PARTIAL_CLONE` notice once per repository. A path is a
  member only at the spelling the snapshot gives it. The tree is not keyed, and its run is uncached,
  when a skip-worktree file is on disk inside a directory a sparse index holds collapsed, when two
  snapshot paths may be one file on the volume (one `dev` and the same `ino`, or an `ino` of 0, which
  cannot prove them distinct), or when an LFS path is in neither
  pulled nor pointer state. The parser kind qualifies a key and is never hashed. One byte string under
  one parser kind has at most one key per key kind. The run's manifest is the only source of a file's
  identity for every lane. Every lane reads through the run's one content cache. Every object read
  runs with `GIT_NO_REPLACE_OBJECTS=1`, so a replace ref never answers for an object id. The build
  lanes read disk by owner ruling: `vat skills build`, `vat skills package`, `vat build`'s skills
  lane, `vat claude plugin build`, `vat skill test run`, the packager's link rewrite, and
  `vat rag index` have no members; they read every file from the working tree and key it
  by its disk checksum, one read per file per build, through the run's content cache. A build ships
  working-tree bytes (CRLF on an autocrlf checkout), and its link rewrite uses facts parsed from those
  same bytes. The packager's plain copies are copied from disk, one read per asset, outside the cache
  (`packages/agent-skills/src/bundle-copy.ts`).
  A member needs no re-hash at use: its bytes come from the object store under the id that names them,
  and a missing object refuses the run `INPUT_UNREADABLE`, naming the object. A member's facts
  describe its blob, so a file whose meaning exists only after a smudge filter other than Git LFS is
  extracted as its stored form; non-LFS filters are out of scope by owner ruling. A store-off run keys
  every file from disk. Rejected: SHA-256 of a member's disk bytes beside its object id; reading a
  validation run's members from disk; a build shipping git's stored form, because a build ships what
  the developer sees on disk; a second content reader beside the run's cache; a table mapping object
  ids to SHA-256 keys. Rejected (the 2026-11-19 choice):
  keying only tracked files unmodified since the index by object id, because the dirty-corrected
  snapshot already hashed every edited and untracked file it lists, so keying them again from disk
  reads and hashes them a second time.
- **Normalization beneath an unchanged tree hash.** Was: an open hole until the stat memo lands.
  Now: outside what VAT supports; VAT does not defend against normalization differences. Rejected:
  closing the hole for files whose meaning depends on normalization.
- **Warm path.** A warm store hit proves the tree unchanged; no lane re-admits or re-hashes files to
  prove it again, and a mid-run re-check uses git's tree comparison. "One run" is one VAT process;
  the supervised checks child of `vat validate` is a separate process (on a warm store it can start during the resources phase, see
  [resource-scanning-and-caching 3.7b](resource-scanning-and-caching.md#37b-the-checks-child-starts-during-the-resources-phase-on-a-warm-store)). Enforced by
  `packages/cli/test/system/work-counters-validate.system.test.ts` (`content.read`,
  `content.hashed`, the parse lookups, `registry.admitted`, `registry.built`). The store is on by
  default; a store-off run is held to correctness only.
- **Non-goals.** Was: cross-host or container-shared stores. Now: sharing across machine kinds;
  same-kind restore (CI save and restore keyed per runner OS) is in scope. Content-keyed entries hit
  across machine kinds, and by the first change above that hit is correct; machine kinds are
  separated by the CI cache's own key and the extent key's root id. I2's runtime tuple is the one
  input that can change facts for the same bytes. Rejected: a host-bound store, which forbids CI
  cache restore for no soundness gain.

Built: the one-read rule, as one admission per VAT process run (`RunContext`, `RunPopulation`, and
registry views per phase; see [content keying](./content-keying-and-git.md)), for `vat validate`,
`vat verify`, `vat resources validate`, `vat skills validate`, `vat resources scan`, and the build
lanes `vat skills build`, `vat skills package`, `vat claude plugin build`, `vat skill test run` and
`vat rag index` (each opens its run before skill discovery, so a file is read once);
`vat audit` and `vat ard emit` are not covered yet. Store hydration is built for the
resources view: on a warm store hit each member is admitted from its stored blob facts
(`stored-admission.ts`) with no read, hash or parse; skill discovery and the skills phase are served
from stored `skill_text` facts (`skill_text_facts`, `skill_text_matches`), which the markdown parse
job computes beside the other markdown blob facts, with a per-file fallback that reads and scans a
file the store does not serve, counted as `skillText.storeMiss`. Built: snapshot members keyed by
object id and read from git's object store in the cached validation lanes (I2a, amended
2026-11-24), and the build lanes reading every file from disk through the run's content cache (I2a,
amended 2026-11-26). Not built: incremental repopulation, and I2's runtime tuple in the parse-cache
and blob keys (a namespace carries the VAT version only); for row sets, the extractor's code
identity, the contract module's identity and the runtime tuple, none of them a key column yet (each
a [register](./fact-extractors-hazard-register.md) row).

## Amendment 2026-11-28: map and reduce

By owner ruling, the fact store is stated as a map and a reduce
([The shape: map and reduce](#the-shape-map-and-reduce)). The clauses it changes, each amended in
place: P4 (the adopter map contract is the real second extractor), I5 (a stored reduce is pure over
its recorded reads; an adopter map's purity), I9 (adopter maps and code reduces load only when named
and demanded; a stored hit loads no TypeScript), I10 (derived relations come under it as stored
reduces), I11 (the extractor contract is the map contract, on one parse), the settled decisions on
cross-file facts and on the cache namespace, and the per-file purity ruling (an adopter map's rows
also depend on its code and parameters, which its key carries). New: I12 (a stored reduce records every read) and
I13 (map output is derived facts, bounded). The new hazards are rows in the
[register](./fact-extractors-hazard-register.md). Everything marked planned stays planned until the
change that builds it proves its enforcer red, per the rule below.

## How this ADR changes

- **Implementation is the oracle.** When a build step finds a clause wrong or unbuildable, that step's
  PR amends this ADR in the same change, and names the amendment under its own heading in the PR body.
- **A new hazard becomes a row in the [hazard register](./fact-extractors-hazard-register.md),** not a
  new rule here.
- **A changed Settled decision keeps its old choice as the new rejected alternative,** with the reason.
- **Review covers the amended clause together with the code that proved it.**
