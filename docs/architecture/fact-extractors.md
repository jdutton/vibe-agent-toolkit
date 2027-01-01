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
is one producer's rows for one file, under its [row-set identity](#row-set-identity); the **extent** says where content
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
A plain overview for a newcomer is [Map and Reduce: An Overview](./map-and-reduce-overview.md).

### Map: per-file facts from one parse

- **One parse per file per kind, shared.** A file is parsed once for each parse kind that a demanded
  map consumes, and every map of that kind runs on that one tree. Built for the row-set stage: the
  instances that route one file to one parser under one variant share one parse job, and their
  consumers run over the one parse it makes (`data-stage.ts`, `row-set-consumers.ts`). `data` and
  `ts` route no file in common, so today each such job has one consumer. A `.npmrc` has no parsed
  form to share: its reader scans the text. Adopter maps share one parse among themselves, in a job of their own
  (`map-stage.ts`): a file that `data` or `ts` and a map both read is parsed once for each, by the same parser
  (`data-extractor.ts`, `ts-extractor.ts`), and so is a Markdown file that VAT reads for its links (`markdown-processor.ts`). A question about a name parses a script once more (see [What VAT deliberately does not do](#what-vat-deliberately-does-not-do)). Planned: maps as consumers of the built-in instances' own jobs.
- **A map may consume several kinds.** A map declares the kinds it consumes. It runs once per file
  of each kind, on that kind's tree, and writes one set of declared tables whose rows carry the kind
  they came from, so a guard that scans identifiers, Markdown, HCL, KQL and YAML alike is one map
  and one reduce, with no union of per-kind maps. Built for `raw`, `json`, `jsonc`, `jsonl`,
  `yaml`, `ts`, `tsx`, `dts`, `js` and `markdown`; the other kinds are planned.
- **Parser maps and consumer maps.** For a kind VAT does not parse, an adopter **parser map**
  declares the kind and turns the bytes into a tree. Any number of **consumer maps** of that kind
  run on that tree, as the built-in maps run on VAT's own parse: only the parse is shared. Each
  consumer is cached under its own [row-set identity](#row-set-identity), which holds its parser
  map's, and fails alone; a parser map that fails on a file fails its consumers for that file. The `raw` kind needs no
  parser: a consumer of `raw` receives the file's decoded text, so a pattern scan over every text file is
  one map. Built: a run maps files as `raw`, or parsed, as the kind `data`, `ts` or VAT's Markdown would read the path as
  unless a collection gives it a type VAT's tables name (`mapKindFor`), through one job per content and kind for all the maps
  that read it (`map-stage.ts`, `modules/map-file.ts`). For a file whose name gives it a kind and whose bytes are not text, a map that lists `raw` has
  a stored `BLOB_NOT_TEXT` under that kind, and its rows and route under `raw`. The rest is planned.
- **Input.** A map receives the file in memory, never its path: its kind's tree (the parser map's
  tree for an adopter kind, the text for `raw`), its parameters, VAT's line helper and
  text-bounding helper as capabilities, and, for a TypeScript kind, the functions of
  TypeScript that read a node and the two that say what a name refers to (`declarationsOf`, `globalStatus`, below). Nothing else. Paths join the rows at copy time through the extent, as the
  built-in row sets do, so identical bytes at two paths share one row set and a rename with
  unchanged bytes moves no row (I2; settled: TypeScript facts come from per-file syntax). A map never
  reads a file, the environment, the network or the clock.
- **Routing.** A map's declared paths and kinds are its routing, static like every route (I4): a
  file is the map's input only at a path the map's paths match and under a kind the map declares.
  The copy joins a map's rows to a routed path only on its whole
  [row-set identity](#row-set-identity), as the built-in instances' rows join only on routed
  (blob, variant) pairs, so identical bytes at a path outside the map's paths get no rows there, as
  a cold run gives none. Built (`map-routing.ts`): config's `include` and `exclude`, `resources.unmapped`
  for every map at once, and the kinds the module lists. A file config chose and the module takes no
  kind of is counted, by extension. A map no file reaches refuses every statement that reaches it, unless
  its own `allowEmpty` is set. So is the join (`writeMaps`, `run-database.ts`).
- **The tree.** One tree is shared by every map of its kind for one file, and all that a map can reach from it is frozen: its
  nodes, their lists, their prototypes and what any property or method answers with. So a write throws, and no map changes
  what the next one is given. A TypeScript tree is the parse the `ts` rows use (`parseTs` in `ts-extractor.ts`): the vendored
  TypeScript's AST (the 6.0.x line, whatever version the project compiles with), the same refusals, under the variant's synthetic
  file name (`SYNTHETIC_NAMES`), JSDoc parsed for type errors (`JSDocParsingMode.ParseForTypeErrors`). Its nodes have their
  parents and their methods. Built (`modules/closed-typescript.ts`): the vendored file is evaluated a second time, in a context
  of its own, whose prototypes and built-ins are frozen, on a thread's first script to map. The `ts` rows keep the plain copy,
  so they pay for no freezing. What TypeScript fills in when it is asked (a node's modifiers, a file's lines) is filled in
  before the freeze, and the tokens and lists `getChildren` makes are frozen as they are made. `SourceFile`'s `update`, which would
  change the tree, throws. `resources/test/helpers/unfrozen.ts` walks a tree by rule, through every property and every method
  a map may call, and finds nothing open.
- **TypeScript and line positions.** A map of a TypeScript kind receives, beside the tree, `ts`: the functions of VAT's TypeScript that
  read a node and need nothing but it, and its `SyntaxKind` and `NodeFlags` (`modules/ts-api-names.ts`, held equal to the published type
  `TsApi` both ways). It never receives the module, which reads the disk and the environment through its own `sys`. This is not the
  [facade](#soundness-a-served-answer-equals-a-cold-recompute) of the stored reduces, whose members resolve modules. A map
  takes line and column from the line helper it receives, under VAT's line rule: 1-based, the column in UTF-16 code units, CR, LF
  and CRLF one break each, and U+2028 and U+2029 not breaks. The tree's own line methods answer by the same breaks, from 0 as TypeScript's do.
- **What a name refers to.** A map of a TypeScript kind may ask what the file declares for a name (`declarationsOf`) and how a use
  stands to the global of that name (`globalStatus`). Built (`modules/inside-names.ts`): the first question about a file parses its
  text once more, runs TypeScript's binder over that private tree and asks TypeScript's own scope walk, which needs no type
  checker; the answers are nodes of the frozen tree. A file no map asks about is parsed once. The second tree is there because the
  binder writes on the one it is given. **Plain JavaScript is bound as TypeScript is.** For JavaScript alone the binder takes `require`,
  `exports.a =`, `this.a =` and comments for declarations, and puts some where no program has them: a `const` made by a `require` in the
  function around its block. So the private tree's mark of JavaScript is taken off before it is bound. The type checker shares that
  binder, so ESLint's scope analysis is the judge there. The walk is corrected in one place: a declaration in a function's body does not answer in that
  function's parameters or computed name, where the running program cannot see it. **`hidden` and `imported` need two readings to agree.** The program that runs
  is the one TypeScript emits, and it leaves no local for an exported variable or an import: it rewrites each use it finds by a walk of its own, uncorrected.
  So the answer is `possiblyGlobal` when the walk met any other declaration of the name on its way, and, for JavaScript and scripts, when the text parsed and bound
  once more as TypeScript compiles it (with the mark, and not strict) gives another declaration. That third parse is made only for a file with such an answer to
  confirm. `declarationsOf` keeps the first reading. Agreement is not enough by itself: the declaration must also be of a form that was compiled and run
  beside a planted global, or for types compiled, and seen to hide it. Those programs are the file as written, and as TypeScript 6.0.3 emits it, for a program that compiles without errors, to CommonJS or ES modules
  for the targets ES2015 to ESNext. System, AMD and UMD output and other compilers' are not judged, and the answers are no proof against code written to deceive.
  Of a namespace in several blocks, what the use's own block exports by that name must hide it, because TypeScript takes it for a local there, even where it leaves nothing behind; a variable is the exception. What the top level of a
  CommonJS file declares is not called `hidden`, since what loads it decides whether that is the global scope. **Nor is what TypeScript may move.** For
  an older target it takes a pattern out of a function's parameters, and the variable out of a `for...of`, into the body, and leaves what stands
  beside them. So a name that a parameter's pattern declares is not `hidden` in the rest of those parameters, nor the variable of a `for...of` in what
  it goes over, nor a pattern's name in a `catch` at a script's top level, where it may become a `var`. **A type or a namespace that runs needs a value to
  hide it:** `import a = N` and `import a = N.b` keep `N`, and `emitDecoratorMetadata` keeps the types in the signatures of a class that has a decorator. **An import is not called `imported` in the key of a
  `declare` or `abstract` member:** TypeScript drops an import that nothing else uses, and keeps the key when the member has a decorator. Which kinds of node hold a name, and as
  what, is a table (`modules/name-kinds.ts`), and a kind it lacks is an error. **What it rests on in TypeScript is in no published
  type** (`NAME_INTERNALS`, checked as TypeScript loads), so these suites guard an upgrade: cases by hand with each internal broken in turn
  (`names-internals.test.ts`), the type checker's own answers (`names-checker.system.test.ts`), ESLint's for JavaScript (`names-in-javascript.system.test.ts`), and programs run beside a global
  (`names-in-programs.system.test.ts`, `names-in-classes.system.test.ts`, and `names-between.system.test.ts` for a second declaration in the way).
- **Output.** A map declares its outputs, and the declaration is part of its identity. **Tables** are
  the default: strict columns, each text column with a declared length limit, written as rows into
  the store at map time, once per changed file
  (Built: the row-set tier, [resource projection](./resource-projection.md#the-row-set-tier-shipped-for-the-data-and-ts-instances)).
  A row is a match: what matched (a parameter entry, a pattern id, a node kind, or a captured
  literal value bounded by the map's declared column limits) and where (line and column), never
  lines or surrounding text. A table declares no `path` column; the path is VAT's join. A
  **per-file document** (one JSON value, read by a code reduce, projected into SQL only for a run
  whose SQL reduce consumes it) is an option built only when a code reduce needs one (Planned; the
  blob tier's per-file facts are the built precedent). Either way the output is derived facts, never
  a copy of the file (I12).
- **Parameters.** A map's parameters are part of its key, and each is stated in config: none comes
  from a relation. So a map needs nothing but its file, its code and config, and no file is parsed
  twice to learn a parameter. A vocabulary held in source, code or JSON, is imported: a map may import
  a relative module or JSON file, which enters its code digest, so an edit to the vocabulary misses that
  map's rows. A rule over facts of other files is a join, in the reduce. Cost: a vocabulary edit
  re-maps every file of that map's kinds, and no other map's rows move. Built.
- **Key.** A map's output for one file is keyed by its [row-set identity](#row-set-identity). Built-in
  maps are VAT's code, so the cache namespace (the VAT version) is their code identity. An adopter
  map's key names the runtime: I2's list and SQLite, one digest for maps and code reduces alike
  (`runtime-identity.ts`), so two Nodes on one machine keep two copies of its rows. A built-in map's
  names none, the bound the [register](./fact-extractors-hazard-register.md) accepts. Built. What a map
  declares may depend on the runtime too, so it is stored under the same digest (loading, below).
- **Two store tables for every map's rows.** What an adopter's maps declare is in no store table's shape:
  `map_rows` holds each row as one JSON array, under its table's place in the declaration and its own
  place in it, and `map_failures` a row for a file whose text stops the map (`map-row-sets.ts`). A file a
  map finds nothing in costs its ledger row and no other. The declaration's digest is part of the
  [row-set identity](#row-set-identity), so an edit to one map's columns misses that map's rows and no
  other's, and no row is ever read under another declaration than its own. The copy into the run database
  gives each value its declared column (`map-tables.ts`); it writes the numbers of a `real` column from
  JavaScript, since some SQLite releases read a JSON number a last digit off. Built. Rejected: a physical table for
  each declaration, which a shared store would have to make and drop as maps come and go.
- **Which failures are stored.** Those the file's text decides: the map threw, or its output passed a cap. A run's
  own time, memory or lost thread is never stored, nor is a file that could not be read or a module that could not
  be used. A stored failure of a credential file records that the module's own words were withheld. The same text
  under an ordinary name has another content key, so it is mapped by itself and keeps the words. Built.
- **Per-map caching.** For each file, the run finds which demanded maps have no stored output for
  its key, parses once per kind, and runs only those maps on the one tree. Changing one map's code or
  parameters misses only that map's rows; no built-in or other map's rows move. Built
  (`rowSetCoverage`, `store-hydration.ts`; `MapStage`, `map-stage.ts`).
- **Built-in and adopter maps.** VAT's extractors (`data`, `ts`, the markdown blob facts) are maps
  VAT ships. An adopter map is a plugin, loaded only because config names it (I9, I11) and held to
  the purity guards below. A map is a reusable parser: named once, consumed by every reduce that
  names its tables. VAT's built-in TypeScript facts stop at syntax and module resolution:
  declaration rows with their literal initializer, and reference and call rows for imported symbols,
  are adopter maps until a second project needs the same fact. Built: the adopter map contract, for
  the `raw`, data, TypeScript and Markdown kinds, its rows stored.
- **The tree of a data file.** A map of a data kind is given each document's nodes as written, with where each starts and
  ends, and each node's plain `value` (`projection/data-tree.ts`, `data-yaml-tree.ts`). The tree is built beside the parser and
  crosses into the map's context as numbers and texts, and the objects are made there, so a map holds nothing of
  the host's. The value is what `data__values` says of the file: aliases followed, the last of a repeated key. What
  differs is the caps: a tree is held to the file's size and its depth, and never to the rows `data` would make of it.
- **The tree of a Markdown file, and its fences.** The tree is what VAT's one processor parses (`modules/markdown-tree.ts`). It crosses into the map's
  context as JSON, and is frozen there. The text of a fenced block is not a piece of the file: the marks of the lists and quotes around it are gone from
  each line. So each line is found again from the end of its line in the file, when a map first asks where it is. A fence is parsed when a map asks, on the parse
  thread, by the reader a file of that kind has, once for each kind for all the maps of the file (`modules/fences.ts`). The TypeScript of maps is
  made only when one asks for a script. A fence that overflows a parser's stack fails every map that asked for it, though the map
  catches the error, and ends the thread, since the parser may misread what it is given next. The file's other maps keep their rows.
- **The map VAT ships.** `vat:text-search` finds patterns in a file's text (`modules/text-search.ts`). Its tables come from
  its parameters, which no module's can, so VAT writes the module's text from them, and that text is loaded, isolated,
  limited, stored and routed as any map's: there is no second path. Its identity is that text, so a changed pattern is
  a changed module, and two entries with the same patterns share rows. Its tables hold a line and a column, never text.
- **A test runs the run's own code.** `runMapOnText` and `runReduceOnRows` (`resources/src/projection`) load the module config names and run
  its one job, without routing, statements or the store. `runCheckOnFiles` (`cli/src/testing.ts`) makes a git repository of the test's files and
  runs `vat resources check`'s own function over it with nothing kept on disk (`withoutDiskCaches`), so no rule of a run is written twice. The adopter's config is given
  to that repository from outside (`withGivenConfig`); only the `module` of a map or a reduce is still read where it stands.
  A process keeps what it compiled by the text it compiled (`modules/compiled-modules.ts`), so the next call compiles only what was edited. What git
  says of the modules' repository is asked for again in each call: the names in its index, and the new files in the folders of modules it does not
  track (`listedGitContentHolds`). It takes no snapshot there unless git gives no answer, a file or its folder is there in another case, or those
  folders are many. So much of what stops git from staging the whole tree stops a real run and, unless they take a snapshot, none of these three: a file elsewhere that git cannot read,
  a repository nested in it without a commit, or a required filter, such as Git LFS, whose program is missing.
- **Loading an adopter map.** Only a named map is loaded (I9). A map is a TypeScript or JavaScript
  module of the repository. VAT compiles it with its vendored TypeScript on a parse thread, one file
  at a time and with no type check, so it needs no build step, no installed package and no Node flag.
  It may import other modules and JSON files of the repository by relative path with their extension,
  types from anywhere if they are marked `type`, and as a value only `defineMap` and `defineReduce` of
  `vibe-agent-toolkit/authoring`. A declaration file is refused. Every
  other import is refused by name, npm packages and Node's built-ins included, and so is a module or
  import that is not git content, lies outside the repository, is reached through a symbolic link or
  is a credential file. Modules run as the language says: a name imported stays live, `const` stays constant, and
  reading an export before it is set throws, in a circle of imports too. A name bound twice, a second export of a name,
  an export of nothing and a name that begins `vat$` (VAT's own) are refused. What `defineMap` returns carries the
  map's `tables`, frozen, for another map to share. Loading answers which kinds a map reads, and a caller must ask
  (`reads` in `modules/load-map.ts`) before it hands the map a file of one. A map's function is synchronous: a
  returned promise is a failure, and so is a promise it left running that fails. Built
  (`modules/load-map.ts`, `map-loading.ts`): a run reaches the maps of `resources.maps` that its statements name.
  What a module declared is stored with the text digest of every file it was made of (`map-declarations.ts`), so a run
  loads a map only when one of those files changed or a file lacks its rows. An import names one exact path and nothing
  is probed, so while those files read the same no import can mean another file. The record is in the stored-reduce
  tier (computed by `map-declaration-subject.ts`, held to the reduce zones like the others), whose byte budget removes the ones no run has asked for longest: those of a module that is gone, or was edited.
- **Purity guards protect the cache, not the machine.** A hidden input (a file read, an environment
  variable, the network, the clock) makes a stored row wrong for the next tree that shares the key.
  The guards exist only to keep caching correct; they are not a security sandbox, and adopter code
  keeps the user's rights (register: plugin trust). Built for every kind of map, on the parse pool's threads:
  - **a context of its own** (`node:vm`, `modules/frozen-context.ts`), which holds no Node global and
    no importer. Its globals are a fixed list (`modules/listed-globals.ts`): the language's own, without
    those that read a clock, randomness, the host's locale or the garbage collector, that share memory,
    that schedule work or that compile text, and of `console` five methods: `debug`, `error`, `info`, `log` and
    `warn`. A test compares the list with a real context both ways. So only the keyword `async` makes a promise, and
    VAT waits for late failures only after a map whose code has it;
  - **one boundary** (`modules/inside-context.ts` states it): only code compiled into that context before any module
    runs reads, tests, walks, calls or converts a value a module made, since any of these may run the module's code. The
    host is handed JSON text, and holds one such value, unread: what a promise failed with. `module-boundary.test.ts`
    runs each way in with values that report who touched them. Node itself reads a promise that failed before VAT is
    told, so a module that gives one a prototype that throws ends its thread, and that map alone is refused;
  - **printing changes no row**: what a module prints is worked out whether or not it is kept, up to 65,536
    characters for a file, and a last line says when that was passed;
  - **everything shared frozen**: what a global or a piece of syntax leads to (an async function's `Promise`, a
    generator's prototype, the error that `using` throws, the accessors of `error.stack`), so nothing written there outlives a file. A test walks a
    context from one instance of each kind of object that syntax makes;
  - **fresh modules for every file.** The compiled code is kept and each module's top level runs again,
    so a counter, a `/g` regular expression or a cache in a module starts afresh;
  - **frozen input**, and rows copied out of the context and checked against the declared tables;
  - **the parse pool's limits** of time, heap, stack and output, and a cap on free text relative to the
    source (I12). The heap limit counts the bytes of buffers, and one buffer holds at most 64 MiB. Every `catch` a
    module writes passes a stack overflow on, and so does every handler of a promise, one inside a `SuppressedError`
    included.
    Four gaps are known. The language itself hides an overflow in three places, so there a row can depend on where
    the stack ended: in a `finally` that returns, throws, breaks or continues, in the function given to a promise once it has resolved it, and in
    an iterator's `return()` while another error is thrown. The time limit stops a thread only between the engine's own steps, so one long call, such as a sort,
    ends late. A promise settled with an object whose `then` is itself a method of a TypeScript tree is never settled, so the rows a map would
    add after that `await` are missing without an error; a function of the map's own as `then` works. And the engine can still end the whole process: at its own ceiling, when a thread takes memory
    faster than the pool samples it, on a regular expression nested many thousands deep, and on Node 22 where a map calls itself
    until its stack is almost full and only there uses a regular expression for the first or the second time, which the engine then has to
    compile. Of 71 depths tried there with one expression, one apart, five ended the process, and at the others the file was read or failed. VAT cannot compile a map's
    expressions for it. Those of TypeScript and of the YAML parser it can, and does as it loads them (`useExpressions`, `vendored-typescript.ts`; `packages/utils/src/yaml/library.ts`),
    so a map may read a fence from there. The YAML parser makes two of its own anew each time, and the engine drops them once two collections
    find them unused: VAT renews them before a file's maps run, but a map that has that much collected and only then reads a YAML fence from there can still end the process, and so can a YAML document so large, some 600 KB, that this happens while it is read;
  - **no path**: `error.stack` holds a name and message only, and VAT names the module's own line.

  Later and optional: a
  process fence (a child process under Node's permission model, reads allowed only of the map's
  code), needed only if VAT ever loads maps the adopter did not write. The parse pool is worker
  threads (`parse-pool.ts`), and the permission model is process-wide, so it cannot fence one thread.

### Row-set identity

This is the one definition of a row set's identity; every other page and build spec points here.
A row set's identity is the file's content identity (its git object ID, or VAT's content key off
git; [Content Keying and Git](./content-keying-and-git.md)) plus the identity of every input its
producer's output is a function of (I5), plus the declaration of the tables it writes, and nothing
else: never a path. As built, it is eight fields:
`(contentKey, instance, variant, parametersDigest, codeDigest, tablesDigest, runtimeDigest, mapsBelowDigest)`
(`RowSetId`, `row-set-id.ts`). The digests are of the producer's parameters, of its code and import
closure (I2b), of its tables' declaration, of the runtime it ran on, and of the identities of the maps
below it. All are required and are empty for a built-in instance, whose code is the VAT version's,
whose tables are in the store's shape digest, which takes no parameter that changes a row, reads no
map's rows, and names no runtime: a Node upgrade misses none of its rows. The instance and the digests
are alike for every file, so the store holds them once, in a `row_set_instances` row, and a
`row_set_keys` ledger row holds that row's number, the content key and the variant, unique together.
Whatever keys, covers, ledgers, evicts or copies a row set uses this identity
whole, never a part of it: one field list (`ROW_SET_ID_FIELDS`) gives the two
tables their keys and every statement its match. Rows carry only `blob` and `variant`, so they travel beside the id they belong
to and no reader rebuilds an id from a row. An adopter map's instance is `map` for them all: it fills the digests and
carries the kind it ran on in `variant`, so two maps with one code, one declaration and the same parameters share their rows. Planned: a map that reads another's rows
fills `mapsBelowDigest`, empty until then.

### Reduce: judging across files

- **SQL reduce.** A statement over relations: today's checks (`vat resources check`) and queries
  (`vat resources query`). Built.
- **Code reduce.** Adopter code that declares the columns of each list of rows it reads, which config's SQL gives from any
  relation (map tables, the resolved import graph, `data__*`, `workspace_*`, `tsconfig_*`) and returns rows of the tables it declares, never
  findings: a check reads them as it reads a map's. So a rule whose judge is a worklist or a fixed point SQL says
  badly is still one reduce. It receives rows only, never the store or a file.
  - **Loaded and run as a map is** (`loadReduce`, `modules/load-map.ts`; `runReduce`, `modules/run-reduce.ts`): the same
    refusals, the same frozen context, modules run afresh, one job on the parse pool under its time, heap and stack, and
    what it returns held to its declared columns by the same code (`modules/rows.ts`). A job runs one reduce over the
    rows of one root, which it is not told. Built.
  - **Its rows** (`packRows`, `modules/reduce-rows.ts`): each has exactly the declared columns, checked as it arrives, a
    boolean true or false. They are sorted by the first column, then the next: nulls, numbers, then text by its UTF-8
    bytes (`modules/sorted-rows.ts`), so the order in which SQL gave them decides nothing. A column
    named by a whole number comes before the others, wherever it is declared: JavaScript puts such keys first. They cross to the thread as numbers in
    shared memory with each different text once, and the frozen rows are made in the reduce's own context: sent as JSON or
    as cloned objects, the same rows took more than twice the processor time. Built.
  - **A failure** begins `REDUCE_FAILED: ` and quotes no value; what the module's own error said is kept apart. Past its
    time, or with its thread lost, the code is `RUN_INCOMPLETE`: another run may do better. For all else it is
    `INPUT_UNREADABLE`. The caps are in [the limits record](./fact-extractors-limits.md#the-reduce-caps). Built.
  - **In a run** (`reduce-in-a-run.ts`, `projection-reduces.ts` of the CLI): config names it (`resources.reduces`) with a statement
    for each list. Its relations are its demand. It runs once, after the lenses and after each reduce it reads, over the
    run database, and its tables are written there. Its statements may call only functions with a fixed answer: an allowlist
    (`fixed-functions.ts`), read off the compiled statement. A date function is evaluated in a generated column, where SQLite
    itself refuses the clock and the time zone. It runs on every run. Built.
  - **Planned:** keeping what a slow one returned, as a stored reduce is kept: under the inputs it recorded, never under the rows it was given.
- **Stored reduce.** A derived relation computed from many files and stored per subject under the
  digest of everything the computation observed. Built for the TypeScript resolve
  step (`ts-resolve-step.ts`, subject: one demanded config) and the tsconfig step
  (`tsconfig-step.ts`); planned for the package entry points: subject, one workspace package
  under one (conditions, `moduleResolution`) pair a demanded config uses, its `exports` and `bin`
  entries resolved to files; a `bin` value is a path into gitignored build output, mapped back to
  its source through the output map, with that lookup recorded.
  - **The guarantee** is I0, enforced as stated in
    [soundness](#soundness-a-served-answer-equals-a-cold-recompute).
  - **What enters the key.** A subject's key is the reduce identity, which is the cache namespace
    (the VAT version, covering the reduce's code and the vendored TypeScript), the subject, its
    anchor, and the digest of its recorded calls. Every input arrives as a recorded call through the subject's sole
    handle. A recorded call keeps its question and the answer it returned (a boolean, a listing
    digest, a spelling, an object ID, a digest of gated text or a defect, a row set with its route
    state), and validation matches on that answer, never on the content of the file asked about. The tsconfig subject's output digest (options, `fileNames`, references) is an explicit
    recorded input of the resolve subject. Each emitting tsconfig subject's stored output also holds
    its output-to-source map and its reference outputs (which of its sources have a declaration
    output), computed at that subject's compute, where TypeScript is already loaded. An output-map
    lookup or existence probe is replayed through the combined map of the stored ones and identified
    by its answer: one source, the ambiguous sources, or absent. So a new emitter of an output another
    config already emits, which a cold run answers `TS_OUTPUT_REDIRECT_AMBIGUOUS`, changes the answer
    and misses. A `package.json` read is identified by the whole text served to TypeScript, as the
    host serves it today, so any edit to the file misses; keying it on only the fields resolution
    reads is a [Later](./roadmap.md#later) item.
  - **Validation.** A warm run replays each stored subject's recorded calls through the same host
    answer functions the computation used, never a second implementation, serves the output where
    every call answers the same, and recomputes only the subjects whose calls changed. Validation
    loads no TypeScript: it combines the stored output maps without it. Each value has one source on
    both paths: the TypeScript version comes from the exact version the vendored copy is built from
    (`resources`' `devDependencies.typescript`), never by evaluating the module, and the case rule from VAT's probe (`foldsCase`, `utils`: an entry inside the root looked up in the other case, the platform default when it cannot decide), run once per analysis root and
    recorded as a call of each subject under it, on compute and on validation alike. The probe can
    differ from the real-`tsc` oracle, which probes its own install path, when the analysis root and
    the install sit on volumes with different case rules.
  - **Replay declares nothing.** The data stage reports a defect only at a place a step declared it
    reads. A candidate replayed and found stale had its recorded texts identified (their row-set
    identity or absence code is what a `text` call is checked against) and never declared: only the
    served candidate's texts, and what a computed subject reads, are declared (a served config's texts are registered when it is served, so a fully served run reports them though no later read builds a handle), so a stale candidate
    that named a broken file the tree no longer extends adds no defect to a warm run.
  - **One walk.** A run reaches its configs by one breadth-first walk, level by level: level 0 is the
    configs a manifest invokes, in invocation order, then the configs `resources.typescript.configs`
    declares under that root, in list order, each once, each named from its entry as a `tsc -p`
    argument is (a declared config under no root, or not git content, refuses the family before
    anything is read); each level serves what the store answers,
    computes the rest as one parse job (in the level's order), and names the next level from the
    references of every config of the level, served or computed, in written order. A cold run is the
    same walk with nothing served, so warm and cold reach the same configs in the same order and read
    the same texts. Every refusal (a text that cannot be read or is past a limit, a parse limit, a
    parse error, a reference to a file that is not git content) is the canonically first failing
    config of the lowest level, so two failing configs give the same refusal warm and cold. A config
    the walk never reaches is never declared or read. A refusal still files the answers computed up to it.
  - **One version.** A run that demanded any config reports the vendored TypeScript version, served
    from the store or computed alike; a refusal reports it as a success does.
  - **A fully served run still writes.** It takes the store's write lock once to re-stamp the keys it
    served, so a live set is never the oldest in the ledger. A run that files no answer and whose
    re-stamp fails is not failed by it: the failure is counted (`reduce.restampFailed`). A write that
    files an answer fails the run, except behind an error that already stopped a step (a
    `StoredRowsEvictedError` is the one the caller retries on), which stays the error the caller sees.
  - **A fixed synthetic root.** TypeScript sees one root, `/vat/vat-root`, on every machine; the real
    root is a prefix the host strips at its edge, so no real path reaches a subject, its calls or its
    rows. A path inside the real root is spelled under the synthetic one; every document and row is
    scanned for a root-dependent place before it is written, and a subject that fails the scan is
    recomputed each run and counted, never stored. Output maps are per root: an output of one root
    is absent in another. Where the synthetic root differs from the real one is listed under
    [limits](#limits-of-the-synthetic-root).
  - **What persists.** Per subject: its rows, with no `root` column (like a map's rows, the copy
    joins the run's root id in; today every derived row carries it, a digest of the absolute real
    root, `runRootOf` in `identity.ts`), and the refusals its recorded calls determine (a
    reached file whose pair is defective, a config parse error). A per-run refusal (time, heap, a
    TypeScript load failure) is never stored (I6). A served refusal refuses the relation as a
    computed one does. A subject that is not root-independent persists nothing
    ([soundness](#soundness-a-served-answer-equals-a-cold-recompute)).
  - **What is recomputed every run.** Answers that belong to no subject, such as the root-level
    TypeScript version-skew condition (`versionSkewRows`), are cheap and are never stored.
  - **The recorder is a library.** It knows nothing of TypeScript and lives in `utils` as a
    published API, with content-hash identity for inputs outside git content (gitignored build
    output, `node_modules`), so a project's own per-program and whole-computation memos (the grain
    table below) use the same recorder. The tsconfig parse already records every host call to drive
    its waves (`RecordingHost`, `tsconfig-parse.ts`), though it reads the config's own text outside
    that host.
  - **Failure direction.** A changed input is a recompute, never a stale answer, provided the
    [soundness](#soundness-a-served-answer-equals-a-cold-recompute) enforcer holds.

### Soundness: a served answer equals a cold recompute

**The outcome** is [I0](#invariants) for every answer VAT serves from the store, a map's row set or
a stored reduce's subject: it equals the answer a cold recompute gives on the current tree, at any
analysis root and on any machine that shares the store (another worktree of the repository at any
depth, or a runner the store was restored onto), within I0's accepted bounds. This section is I0's
enforcer for stored answers, stated once; other pages and build specs cite it by name.

**Questions outside the root.** The host answers every question about a path outside the root by
one closed rule: absent. The recorder records such a question as one class, independent of its
spelling and of how many are asked, so a subject that probes `<ancestor>/node_modules` up to the
filesystem root for a bare specifier no package provides records the same calls at a root of any
depth. This changes today's host, whose directory index records every ancestor of the root, so
`directoryExists` on an ancestor answers true (`DirectoryIndex` and `directoryExists` in
`ts-resolve-host.ts`): an ancestor of the root is outside the root and answers absent.

**The narrower default.** An output is stored only when it is root-independent: its rows and, for a
stored reduce, every recorded call, question and answer alike, depend only on the tree below the
root, never on where the root sits. A subject whose stored output names a path outside the root
(`..`, or another drive) is not stored: it recomputes on every run, as today, and is counted. A
map's rows hold no path of the host: its context has none to give and its errors carry none
([map](#map-per-file-facts-from-one-parse)). `module-pool.integration.test.ts` runs one map in repositories of
two depths, and `module-limits.system.test.ts` under two time zones and locales, and its rows are the same.

**The enforcer is structural**, so that no list of inputs, members or columns has to be complete:

- **A sole handle.** A stored reduce's per-subject function takes one parameter, the recording
  handle, and every input reaches it through that handle as a recorded call. A lint rule on the
  function's signature and closure fails a second parameter or a captured reference. The imports it
  exempts are held by their transitive closure instead: no I/O built-in and no module-level mutable
  state anywhere in it, asserted both ways in the pattern of `parser-import-boundary.test.ts`.
- **A facade.** A reduce receives VAT's TypeScript only as a facade, never the module,
  as a named capability on the handle whose identity is the cache namespace (the VAT
  version). A map never receives the module either: it is given a tree and the functions that read it
  ([TypeScript and line positions](#map-per-file-facts-from-one-parse)). A member is admitted only by rule: a conformance test proves that it reaches no `sys`,
  no default host and no observable mutation of the tree (a cache filled from the tree alone is not
  one, per [the tree](#map-per-file-facts-from-one-parse)). Every member not admitted throws, and
  the facade and the namespaces it exposes are frozen. The resolution entry points a reduce uses
  take an explicit host, and every constructor that would default its host to `sys` throws.
- **Per-subject state.** Nothing a subject's computation holds is shared with another subject or
  outlives it: a run-wide memo is built per subject or served behind the handle, and a memo shared
  across subjects is forbidden by name. An object a facade call creates belongs to the subject that
  created it.

**The proof.** A stored-against-cold differential: after each edit class, a stored run's answer
equals a store-off cold run's, and the recomputed set equals the expected set. The edit classes are
derived from the input classes, one per recorded call kind and per input the handle serves, so a new
input kind brings its class with it, and a planted read that bypasses the handle turns it red. The
classes always include a relocated root: the same tree at a second root of a different depth, sharing
one store, with a subject whose output names a path outside the root and a subject importing a
package nothing provides. There every answer equals cold, every root-independent subject is served
rather than recomputed, the unresolved import's subject included, and the subject whose output names
the outside path recomputes. For maps the same differential runs over edits to map inputs,
parameters, code and parser maps. The red cases each build must fail on are named in its build spec.

### Limits of the synthetic root

Fixing the root `/vat/vat-root` buys one answer on every machine and costs these differences from
`tsc` at the real root, each a named exclusion in the path sweep
(`synthetic-paths-sweep.integration.test.ts`) that compares every helper against real `tsc`:

- An import, `extends`, reference or option that spells the real root's own location stays
  unresolved where `tsc` resolves it (`../<the root's directory name>/src/x.js`, or an absolute path
  into the root): VAT sees a path outside the root and answers it absent.
- A root inside a `node_modules` directory is no longer treated as external library code.
- A path option that leaves the root (`outDir`, `rootDir`, `baseUrl`, `tsBuildInfoFile`, `typeRoots`,
  `rootDirs` and the rest of the path options) is published as the config wrote it: an absolute value
  as written, in forward slashes with its dot segments removed; a relative one joined to the directory
  of the config that wrote it, every `..` kept. The synthetic root is two levels deep, so TypeScript's
  own relativization of such a value clamps at its `/` (`outDir: "/tmp/build"` would read
  `../../tmp/build`, a place at the real root `/home/u/repo` that is `/home/tmp/build`), and the config
  is root dependent, never stored. A value whose option name is spelled in another case than
  TypeScript's, or whose written spelling does not resolve to the value TypeScript used, keeps the
  clamped spelling.
- A file whose name contains a backslash on Linux or macOS is read as a nested path.
- An output of one root that lies inside another root is absent in the other.
- An output file outside the root is absent, so an import `tsc` redirects through it to its source
  (an `outDir` of `../dist`) is `unresolved` in VAT.
- A real absolute path spelled `/vat/vat-root/...` is read as inside the root.
- A climb that re-enters through a directory named `vat-root` (`VAT-ROOT` on a case-folding root)
  reads the root's own file where `tsc` reads the outside one.
- Case folding comes from a probe inside the root (an entry with a cased letter, stat'ed in the other
  case). An entry on another device than the root (a volume mounted over `node_modules`) is skipped,
  since its inode is another disk's. When it cannot decide (the OS refuses the stat, the root holds no
  entry with a cased letter on its own device, or the file system reports inode 0) the rule is the platform default, as `ts.sys` assumes: Windows and
  macOS fold, other platforms do not. A folding root is folded as TypeScript's `toFileNameLowerCase`
  folds it (`\u0130`, `\u0131` and `\u00DF` stay), not as `toLowerCase`.

Questions outside the root are answered by rule in the resolve step, so they never make a resolve
subject root-dependent; the tsconfig step still refuses an `include`, `files` or `extends` that
leaves the root.

### Demand: nothing runs that no reduce names

Demand flows backward from the reduces a run declares. A SQL reduce demands the relations it names,
read off its tokens (`relationsNamedBy`, `statement-relations.ts`); a code reduce names the maps and
relations it consumes. A map runs, and a stored reduce is validated or computed, only when some
declared reduce names its table or its name; a consumer map demands its parser map. One that nobody names never loads, never runs
and writes nothing. Built for the built-in instances and resolve steps (`rowSetDemandOf`,
`data-stage.ts`): an instance no statement demands is neither routed nor extracted, a run that names
only `data__*` relations loads no TypeScript, and a run that names no row-set relation reads, decodes,
extracts and writes no row set (the `rowSet.*` work counters stay zero). Built for stored reduces, held by the `reduce.*` work counters, and for
adopter maps and code reduces, held by the `map.*` ones, `reduce.modulesLoaded` and `reduce.run` (`reachOf`, `adopter-reach.ts`): a map read only by a reduce that
is demanded is demanded too.

### The store and the run database

- **The store** is one SQLite file in the cache directory, holding one tier per kind of fact: the
  blob tier (per-file markdown facts, the harness tables among them as partitioned tables), the
  row-set tier (per-file map tables), and the extents; the blob and row-set tiers each have their own
  ledger, budget and eviction. Built, with a stored-reduce tier beside them (`reduce_keys`), immutable per key
  and evicted by its own ledger and budget (`DEFAULT_REDUCE_TIER_BUDGET_BYTES`, `projection-sqlite`), its shape covered by the store's shape digest;
  a run that finds rows evicted, of any tier, before the copy runs once more over a private file of its own,
  which nothing evicts from; if that file fails too it holds the rows in hand, and is refused only past 64 MiB of them.
  The same tier holds each claimed data file's `dataSchema` verdict (reduce `dataSchemaVerdict`,
  `stored-data-verdicts.ts`): keyed by the row set's identity and the compiled schema's set digest, its
  document read back through a strict schema that joins the shape digest, so a warm `vat validate`
  serves the verdict without loading a row and computes only the pairs an edit moved. Every write of
  a run holds every reduce key the run served or wrote, whichever reduce filed it, so within one
  process one reduce's write never evicts what another served. Across processes it can: a write
  holds nothing another process served, such as `vat validate`'s checks child, which reads the
  store on its own; that child then finds the rows gone and computes them again into a private file of its own
  (the hazard register's row). Planned: a verdict moves out of
  this tier to its own [row-set identity](#row-set-identity), the schema set as a parameter in its
  key, like any map's rows.
  An adopter's maps keep their rows in two tables of the row-set tier, whatever they declare (the map section above).
- **The run database** is in memory and rebuilt every run with only the relations the run's
  statements name. Map tables reach it by a copy inside SQLite: the store is attached read-only and
  each named table is filled by `INSERT ... SELECT` for this tree's keys (`copyStoredRelation`,
  `run-database.ts`). Built. Derived relations are computed into it every run that names them.
  Built, and the tsconfig and resolve relations are served from the stored-reduce tier: a served
  tsconfig row is rebuilt from the stored document, and a served resolve row is decoded from its
  `stored_*` table. Copying those rows inside SQLite is not built; it is a possible later optimisation, sized by
  the [Evidence](#evidence-stored-resolution-on-an-adopter-monorepo) section's copy measurement.
- **SQL over map output, cheapest first.** A copy (built for the row-set tables,
  `copyStoredRelation`; the prototype's copy of stored resolved rows is in the
  [evidence](#evidence-stored-resolution-on-an-adopter-monorepo)); a no-copy mount of views
  over the attached store filtered to this tree's keys (planned option, worth a probe since it would
  also cut the warm copy floor); `json_each` over documents, which re-parses every run and so suits
  only small or rare data.
- **Costs.** An expensive map pays at map time, once per changed file, never per run. Large outputs
  cost store size, governed by the ledger and eviction. Per-run cost is what the reduces read: each
  named map table is copied for the whole tree and each SQL reduce runs over whole tables, so that
  cost scales with the repository, not the change. The no-copy mount is the lever if it dominates.

### Four cache grains, one mechanism

Record the calls a computation made, each with its answer, and key its result on those recorded
calls.

| Grain | Key | Holds | Who builds it |
|---|---|---|---|
| Per-file map | its [row-set identity](#row-set-identity) | syntax facts and same-file data flow | VAT: built, for the built-in instances and adopter maps of the `raw`, data, TypeScript and Markdown kinds |
| Per-subject stored reduce | the recorded calls of one subject over git content, or for a data-schema verdict its row set and schema-set digest | derived relations: the resolved import graph, the tsconfig relations, package entry points; a claimed data file's verdict | VAT: built for the import graph, the tsconfig relations and data-schema verdicts; planned for package entry points |
| Per-program checker memo | the recorded calls of one type-checked program's host, build output included | a type checker's judgement per program | the adopter, with VAT's recorder as a library |
| Whole-computation memo | the recorded read set of a whole run (modules loaded plus every read) | guards that run code | the adopter, with VAT's recorder as a library |

The last two are outside VAT's stored facts by ruling: TypeScript facts cover git content only, and a
checker's program reads gitignored build output, as does a guard that runs built code. VAT's part is
the recorder, a published library whose identity for an input outside git content is its content
hash, so an adopter's own memo keys on the build output and `node_modules` files it read.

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
- **Copy.** The prototype copied its 140,164 stored resolved rows into the run database in 0.07 s,
  so at that scale the copy is not the bottleneck. Resolved rows are not copied today; only the
  row-set tables are.
- **Size.** The prototype's store was 53.6 MB, of which 21.5 MB was read sets stored as crude text.
- **No-use tax.** With no statement naming the graph, no resolve counter ran and nothing was written.

The built tier was measured on a large pnpm/turbo adopter monorepo with 401 demanded configs, warm,
five interleaved rounds (stop point of the stored-reduce build). Every config was served in both
steps and every row equalled a cold run's. A warm `ts_import_targets` count query ran 2.46 s over
the floor (the same run naming no graph), against 12.52 s over it before the tier. Edit cost is measured
separately; this record holds the stop-point figure and, below, the tier's size.

The reduce tier's size was measured by replaying 50 consecutive adopter commits against one carried
store: the tier held 1,220 stored answers totalling 189 MB (logical bytes) and nothing was evicted,
while one commit's live set was about 50 MB. The tier's default budget of 256 MB is set from that
replay: it keeps the 50 commits with headroom, and a run needs the live set only.

### What VAT deliberately does not do

- **Store raw file text for a map.** No adopter map stores a file's text or lines, and no built-in
  adds a text table: a map emits match rows (I12). The built-in maps hold structural facts from which
  part of a document can be rebuilt (the `data__*` nodes, which the tsconfig step re-serializes with
  `jsonTextOf`; frontmatter source and heading and link text in the blob tier), each bounded by its
  kind's schema rather than by I12.
- **Type-checker semantics in stored facts.** Facts come from per-file syntax and module resolution
  over git content. A type checker's answer depends on build output that is gitignored and so is not
  git content (settled: TypeScript facts come from per-file syntax). Per-program checker memos and
  whole-guard memos are the adopter's (the grain table above).
- **Parse a file twice for one kind, for a map.** Every map of a kind runs on the one parse of that
  kind. Three exceptions stand today. A built-in instance (`data` or `ts`) and the maps each parse a file both read, by the one
  parser, as each files its own rows and either may be served from the store without the other. And the
  tsconfig step parses each config's text again (`parseJsonText` in `tsconfig-parse.ts`) beside the
  `data` instance's `jsonc` parse of the same file. And the first question a map asks about a name in a script parses
  that file once more, and plain JavaScript or a file with no module syntax up to twice more, for its thread alone: TypeScript's binder writes on the tree it is given, and the one the maps share is frozen. A richer fact later comes from a parse level: the level joins
  the row-set key, a richer level serves a plainer demand, and raising it re-parses each file once.
  Planned only when a built-in fact gets expensive.

### Rejected alternatives

- **Demand by parsing WHERE clauses** to run a map over fewer files. Unreliable; demand is by
  relation or map name only.
- **A second parse of one kind** for a richer fact or for an adopter map. One parse per file per kind;
  a richer fact is a parse level, and a kind VAT does not parse has one parser map feeding any number
  of consumer maps. The private parse behind the questions about a name is not one: it is of the same text in the same
  way, no map sees it, and it is there only because the binder writes on its tree.
- **One map per kind**, each guard's facts folded into it. Two guards would then share a cache key
  and a failure, and editing one would re-map the other's rows; consumer maps share only the parse.
- **Giving a map the file's path.** Its rows would depend on where the bytes sit, so identical bytes
  at two paths, or a rename, would serve path-dependent rows under a content key. VAT joins the path.
- **Adopter map tables under the store-wide shape digest.** One map's column edit would move the
  digest and miss every row of every tier.
- **Raw text tables**, so a reduce can regex a file. They bypass the no-raw-text rule and make the
  store a copy of the repository.
- **A security sandbox for maps** (`vm`, which is not a boundary, and which VAT uses for purity alone; ShadowRealm, not stable;
  `isolated-vm`, a native dependency; QuickJS or WASM, which would need the tree serialized at a cost
  above the parse). The threat is an honest hidden input, which the purity guards close.
- **A native query engine** (DuckDB over JSON or Parquet). Fast for large scans, but a native
  dependency and a second engine; VAT ships no native binaries.

## Priorities, ranked for any unanticipated trade-off

- **P1. No wrong answer at exit 0 from any hazard in the [register](./fact-extractors-hazard-register.md)** (I0, I1). Each hazard is *enforced* or *accepted* with its bound; a new one joins the register, never blocking the design. A refusal is always acceptable and names its cause and clearing command; a rising refusal rate is a defect.
- **P2. The warm loop is the product:** many fast questions at a cost scaling with the change (I10).
- **P3. Explainable.** Every miss, refusal and answer, from the run's record alone.
- **P4. Built-ins first, plugin generality second.** The plugin contract grows only when a real second extractor needs it. *Amended 2026-11-28:* that need is here: an adopter's slow guards decompose into per-file maps and a reduce, so the adopter map contract is built, after the stored reduces (built), in the [roadmap](./roadmap.md#map-and-reduce-guards-as-maps-over-one-parse-and-reduces-over-the-facts) order, and proven on real guards ([map and reduce](#the-shape-map-and-reduce)); built-ins still come first in that each built-in fact VAT ships is a map like any other. The query surface is the adopter contract (rejected: aliasing a renamed column); pre-1.0 its breaks are batched, each with a rename map.
- **P5. Cold-run speed and store size come last.** They stay bounded.

Methods:

- **Simple.** A mechanism is explainable by one invariant and provable red; of two that hold it, take the one with less state.
- **Measure first.** No warm-path mechanism ships without a lab record of the cost it removes.

## Invariants

Every enforcer is proved red on a seeded violation and lands with the step making its invariant
true.

**I0. Cache transparency.** For the same tree, warm, cold, partially evicted and store-off runs give
identical answers, or one of them refuses (naming the same refusal, and reporting defects at the same
places), at any analysis root and on any machine sharing the
store, within every bound the [hazard register](./fact-extractors-hazard-register.md) accepts,
among them one VAT build (the cache namespace) and one runtime (the runtime-tuple row). The `blob`
column is a key, not a fact, and is outside this: it holds a git object name with the store on, also in
a run whose store fails, and a checksum of the bytes with the store off. *Fails:* the cache moves the answer, or a stored answer depends on where the
root sits. *Enforcer:* a differential run over a corpus, with seeded mutations; for stored answers,
structural, per [Soundness](#soundness-a-served-answer-equals-a-cold-recompute) (built for the tsconfig and resolve subjects).

**I1. Honest answers.** A query or check answers only from facts current for the tree it names, never
another tree or root, or refuses with a code. Absent facts are never read as zero or empty, except
rows a per-kind `accept: [defective]` admits, which `bound` records. *Fails:* a
green check over facts never there. *Enforcer:* a code-owned absence-cause enumeration, a
required field of I3's "absent" result, maps each cause to a refusal code; I0 seeds each cause, both
ways; a containment regression shows a statement counts only its own tree.

**I2. One keying rule: a key covers its observed inputs.** Every stored key (extent, row set,
memo) covers bytes, code, config, options, declared inputs and
runtime (node, v8, unicode, icu, platform, arch); a child process's inputs as declared inputs, or the
artifact is uncacheable. *Fails:* a hit served after an input moved.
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
from `storedTierReads` in `stored-reads.ts`); for the harness tables (partitioned tables in the blob tier), `reachedHarnessRows`; for
the row-set tier, `rowSetCoverage` (`store-hydration.ts`), which covers a row set the read answered
under its whole identity with its head row, and the row-set writer contract; `projection-tier-reuse.integration.test.ts` holds the reuse read to the same answer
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
frontmatter block) is the router's `decideMarkdown`. Every decision is made by one function, `decided`, which
asks whether a file is on the credentials list: by the path it was given, by the other spelling of
its root, and by where its links lead. The answer is in the file's key, and the `data`, `ts` and map stages, which route
by name, ask that key as well (`isListedRealization`), so a link a crawl took for a file is still refused. The parser-kind decisions still made
outside the router, by extension or by a literal kind, are listed and recorded as a known defect
([parser-kind decisions outside the router](../contributing/known-defects.md#parser-kind-decisions-outside-the-router)).
`dev-tools/test/integration/parser-kind-decisions.integration.test.ts` holds three counted lists both ways: the files holding
a kind literal, the callers that decide for themselves or hand over text, and the files holding a parser-routed
extension literal; and it refuses a decision made by a cast outside the router.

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
*Amended 2026-11-28 (built for the tsconfig and resolve subjects):* a stored reduce is pure over its recorded calls: its stored output may be served
for any tree on which every recorded call answers the same, under
[soundness](#soundness-a-served-answer-equals-a-cold-recompute) (I0). An adopter map is a pure function of (its kind's
tree, or the text for `raw`; its parameters, stated in config; its code; and, for a consumer
map, its parser map's code, parameters and variant), and never sees the file's path; its purity guards are in
[map and reduce](#map-per-file-facts-from-one-parse).

**Per-file purity (owner ruling 2026-11-25).** A file's parse depends only on its contents and the VAT config, which fixes its parser route (and, for an adopter map, the map's code and its parameters, whose digests its key carries; amended 2026-11-28). Nothing else a run observes may reach a per-file row. The multi-file layer is a pure function of the manifest, the per-file rows and a closed list of per-run observations: stat results, realpath and link resolution, ignore-oracle verdicts, untracked listings, config and schemas. *Enforcer:* in the `vat validate` parent process on a one-file warm miss, no member is read a second time and no path under the project's parent directory is read beyond the members, the config, its schemas and the ignore files, counted per path at the `node:fs` boundary (`work-counters-validate-edit.system.test.ts`, proved red by a seeded read of each link target in `resolveLinkEntry`). *Not enforced:* reads of files outside that directory, environment and clock observations, the skill and audit link resolvers, and reads in child processes.

**I6. Only key-determined outcomes persist.** A row set is stored whole or not at all, an outcome only
if the key preimage plus the recorded limit determine it, so time, heap, stack-depth
and recursion outcomes, and a parse worker's death, stay per run. A success replaces a stored failure and may be
served under a limit tighter than its own. *Fails:* a timeout on a loaded box
becomes a permanent blank. *Enforcer:* a kill mid-write leaves no partial row set; a seeded per-run
timeout leaves no stored outcome; a seeded success replaces a stored failure.
*Amended 2026-11-28 (built for the tsconfig and resolve subjects):* a stored reduce persists, per subject, its rows and the refusals its recorded calls
determine, never a per-run refusal; one stored refusal refuses the whole relation, as a computed one does.

**I7. One consistent view per answer.** No concurrency hazard makes a run read stored facts as absent or
mixed; each is a [register](./fact-extractors-hazard-register.md) row. *Fails:* parallel checks answer from half of two states.
*Enforcer:* one two-process test per row.

**I8. Termination.** Every run ends with an answer or a refusal within its limit. *Fails:* a never-returning check blocks a commit. *Enforcer:* one stop-at-limit
fixture per blocking class, every wait, child process and handshake included; where the class is
stopped by killing a thread, the fixture proves the thread is gone.

**I9. Trust is explicit.** A plugin loads only because config names it (rejected: auto-discovery). *Fails:* unchosen code runs. *Enforcer:* an installed but
unnamed extractor is never imported. The vendored TypeScript loads only when a statement demands a relation that needs
it: in the parse worker for the `ts` rows, to compile an adopter's module, to give a map a script (a second copy, `modules/closed-typescript.ts`), and for the `tsconfig_*` family's config parse (which a resolved import graph relation also
demands), and on the main thread only for the resolved import graph (`ts_import_targets`, `ts_program_files`,
`ts_import_conditions`), where it runs resolution and the parse of stand-ins built from a closed template set, never a
document's bytes, and for the write scan of a cold store-on run (it loads the path functions to scan the computed answers
for the root's own location) (`module-load-budget.integration.test.ts`, `ts-thread-hook.integration.test.ts`).
*Amended 2026-11-28:* a stored reduce served whole from the store loads no TypeScript, validation
included; only a subject whose recorded calls changed does (built, `module-load-budget.integration.test.ts`).
Adopter maps and code reduces load the same way (built, `maps-in-a-run.integration.test.ts`, `reduces-in-a-run.integration.test.ts`): only because config names
them, and only when a statement of the run demands them.

**I10. The warm path is bounded by the change, plus the rows the statements read.** A warm unchanged run
extracts only pairs with no stored outcome servable under its limit (each counted and named) and writes only the lease
plus one claim per such pair before the answer; a one-file edit extracts only that file's routed pairs. Any other
cost not scaling with the change, decoding a row outside the answer included, is a counted
[register](./fact-extractors-hazard-register.md) row. *Fails:* every check pays for the whole repository. *Enforcer:* deterministic work
counters, store writes included; for uncounted sites, the lab's N vs 2N relative-time scaling of the
warm unchanged path against an interleaved control, per phase: time growing with N beyond its own counter's slope is red
(seed: an uncounted loop inside the extent phase).
*Amended 2026-11-28 (built for the tsconfig relations and the resolved import graph):* as stored reduces they come
under this invariant: a warm run validates every stored subject's recorded calls and recomputes only the subjects whose calls changed,
and a run that names none of them validates nothing. The cost is the [register](./fact-extractors-hazard-register.md) row on validating recorded calls.

**I11. One contract.** Every parser, built-in or plugin, reaches the store only through the extractor
contract; the old path is deleted (rejected: a markdown path beside it). *Fails:* a second path the
contract never exercises. *Enforcer:* an import-boundary lint confining non-literal `import()` and `require` (literal lazy
imports allowed) to the registry module, its
allowlist asserted both ways; the loadable set is exactly the built-ins plus config-named
manifests. I11 holds per parser as each one migrates; a parser not yet migrated keeps its current
path until its migration deletes it. The `data` instance's parsers are loaded only in the parse
worker: `jsonc-parser` by a static import in `data-extractor.ts`, and `yaml` through
`data-yaml.ts`, whose one importer is `data-extractor.ts`. VAT's vendored TypeScript
(`resources`' `vendor/typescript.cjs`) is loaded only by its loader, `vendored-typescript.ts`: by a literal `import()`, or, for the
trees maps are given, by evaluating the file's text in a context of its own. On the main thread only the
TypeScript resolve step (`projection/ts-resolve-step.ts`) loads it, imported only by
`data-stage.ts`; the step's other modules take TypeScript as a parameter and import no file-system module.
The `ts` job's two walks, `ts-import-rows.ts` and `ts-export-rows.ts`, are imported only by the
extractor (and the export walk reads the import walk); the npm `typescript` is a parser library no VAT
parse path imports.
All are held by `dev-tools/test/parser-import-boundary.test.ts`.
*Amended 2026-11-28:* the extractor contract is the map contract. A built-in instance and an
adopter map reach the store through it alike, and a map runs on the one parse made of the file for its kind, never a
parse of its own (what a name refers to is asked of a second, private one, which no map sees): VAT's parse, or, for a kind VAT does not parse, the one parser map whose tree that kind's consumer
maps share. Built for `data` and `ts`: the row-set stage is typed for neither, serves the entries it is given
(`row-set-instances.ts`), and one contract runs over both and over a test-only entry sharing `data`'s parse
(`resources/test/row-set-entry-contract.test.ts`, `shared-parse.test.ts`). Built for adopter maps among themselves (`map-stage.ts`). Planned for parser maps.

**I12. Adopter map output is derived facts, bounded.** An adopter map's stored output is rows of
what matched (a parameter entry, a pattern id, a node kind, or a captured literal value bounded by the
map's declared column limits) and where, never lines or surrounding text, and its size is capped
relative to the source.
Built-in maps are bounded by their kind's schema instead
([what VAT deliberately does not do](#what-vat-deliberately-does-not-do)). *Fails:* the store becomes
a copy of the repository, and the no-raw-text rule is bypassed through a map. *Enforcer:*
the output size cap, refused at map time (`modules/rows.ts`): text in columns with no fixed set of values may
take half of the file's bytes and 256 more. Bound: a partial copy under the cap passes, and so does a whole copy
of a file of up to 512 bytes.

## Hazard register

The register lives in its own document, [Fact Extractors — Hazard Register](./fact-extractors-hazard-register.md):
every hazard the store enforces or accepts, with its status and its enforcer kind or bound.

## Settled decisions

- **Relation naming.** A relation name is the `__` join of instance and table, parts free of `__`; core relations have none. Every relation with a `path` column carries `root`, derived from the schema. Names are lowercase identifiers (columns may be camelCase); the joined name is unique after casefolding; no part has a leading or trailing `_`; reserved names are derived, never hand-kept. Rejected: per-extractor schemes.
- **One diagnostic vocabulary:** one registered code family, dispatched on. Rejected: per-step code tables.
- **A row set's key is columns, not a hash: `(contentKey, instance, variant, parametersDigest, codeDigest, tablesDigest, runtimeDigest, mapsBelowDigest)`** in the `row_set_keys` ledger and the `row_set_instances` row it names; in a row-set table a statement names, a row carries `blob` and `variant`, since each table belongs to one instance. Each later preimage input (declared inputs) joins as a further column, which moves the store's shape digest. Routing enters only as I4 says. Rejected: path, root, commit, tree hash and limits; one key hashed over the whole preimage (content, extractor and contract identity, options, declared inputs, schema digest, runtime), which hides what a key covers and gives the ledger nothing to look up by its parts. *Amended 2026-11-28 (planned):* an adopter map's row set is keyed by its [row-set identity](#row-set-identity), in its own tables, whose physical names carry only their declaration digest; a parameter or code change moves neither a table's name nor the store-wide shape digest. *Amended 2026-12-27:* the three digests joined the identity (it was the content key, the instance and the variant), empty for a built-in instance. *Amended 2026-12-27:* the identity stays those columns, unique in the ledger, but a stored row carries the ledger row's number (`rowSetId`) in place of `blob` and `variant`, which every row of a row set would otherwise repeat. The number is not an identity: no read, copy or eviction orders by it, every one matches the whole identity, a write clears a number's rows before filing its own under it, it is good only inside the transaction that read it, and it never leaves the store file (the run database's tables keep `blob` and `variant`). SQLite never assigns a number twice (`AUTOINCREMENT`), as defence in depth over those rules. The blob tier's rows carry `blob_keys`' `blobId` in place of the content key on the same terms, and its eviction, which broke a tie between keys of one stamp by insertion, breaks it by content key; the reduce tier, whose ledger numbers nothing, keeps insertion order. Rejected: the ledger's undeclared `rowid`, which `VACUUM` may renumber. *Amended 2026-12-28:* the runtime and the maps below joined the identity, empty for a built-in instance; and the instance and its digests moved from the ledger to a row of `row_set_instances`, held once for each instance, which the ledger names by a number on the same terms as `rowSetId`: repeated for each file they were most of the store (ten instances over 16,523 files: 104.1 MB of ledger pages, now 29.5 MB). An instance's row leaves with its last ledger row. *Amended 2026-12-29:* withdrawn, the tables of its own for each adopter map: every map's rows are in the same two tables, and `tablesDigest` keeps one declaration's rows from another. Rejected: a digest over the whole instance in each ledger row, which still repeats one digest a file and hides what the key covers.
- **A stored failure is keyed by its row set's key plus its limit, served only under it or a tighter one.** Rejected: keying failures like successes. Not built for a limit of the run. An adopter map's failure that its file's text decides is stored under the row set's key, which its limits are no part of: they are fixed in a VAT version.
- **No opt-in turns a refused pair into an answer;** `accept` admits `defective` only. Rejected: `accept: [refused]` (P1). `resources.validation` `allow` and `severity` govern only how a refused file is REPORTED: they may clear its finding, so a run exits 0 without it, but its pair never becomes facts, and packaging refuses every refused file it reaches, allowed or not.
- **One file feeds several extractors, and each pair fails alone.** Rejected: one parser per kind as one extractor holding every consumer's facts (one parse per file per kind, shared by separate maps, is the amendment that follows). *Amended 2026-11-28:* one file feeds several maps, each (file, map) fails alone, and the maps of one kind share that kind's one parse, VAT's or a parser map's, so a parse failure fails every map of that kind for that file. Built for the row-set stage's entries: a refusal of the parse (a time, heap or stack limit included) is each consumer's, an output cap only its own. Built for adopter maps too, which share one parse among themselves and none with `data` or `ts`. Planned for parser maps. Rejected (the earlier choice): each extractor parsing the bytes it is routed on its own, which parses a file once per consumer. Rejected still: one map per kind holding every consumer's facts.
- **The manifest is static, checked before code loads, compatible by a digest of the contract's shape plus the contract module's source closure, no runtime tuple.** The contract module's runtime imports stay inside the contract package. Rejected: a version field, a peer range or a deprecation shim.
- **Cross-file facts come from SQL; resolve is the escape hatch; relations needing git are core producers.** Rejected: everything as resolve. *Amended 2026-11-28:* cross-file judging is a reduce: a SQL reduce first, a code reduce over named SQL inputs where SQL says a rule badly, and a stored reduce (a resolve step whose output is stored under its recorded calls) for a derived relation too costly to recompute each run. Rejected (the earlier choice): the resolve step as the only non-SQL route, always recomputed, which made a derived relation cost every demanded subject on every run. Rejected: a code reduce that reads files or the store directly rather than named SQL inputs, which would give it inputs demand cannot see and a cache key cannot cover.
- **git runs with the operator's config; the extent key is git's answer.** The extent key is git's dirty-corrected tree hash and content keys hash the bytes read, so a config, ignore or attributes change that moves membership misses. Content normalized beneath an unchanged tree hash is an open hole until the stat memo lands ([register](./fact-extractors-hazard-register.md)). Every call through `runGit` scrubs git's redirect env and turns its pathspec env off; the spawns vibe-validate's tree snapshot makes are an accepted register row, requested of vibe-validate. Rejected: pinning git, which drops the operator's config. *Amended 2026-11-19: normalization beneath an unchanged tree hash is outside what VAT supports; see [Amendment 2026-11-19](#amendment-2026-11-19-content-identity-per-source).*
- **A row set's id, `(contentKey, instance, variant, parametersDigest, codeDigest, tablesDigest, runtimeDigest, mapsBelowDigest)`, is the one identity of a per-file fact and the unit of eviction:** one `row_set_keys` ledger row per row set, and eviction removes the row set from every table of its instance with its ledger row, in one transaction. Rejected: a per-extent presence summary. *Amended 2026-11-28:* the identity is defined in [Row-set identity](#row-set-identity), for built-in instances and adopter maps alike; everything else in this decision holds per map.
- **The cache namespace's end state is exactly a shape digest of the core and store-protocol tables plus the store-protocol implementation's code identity.** Rejected: a namespace keyed on all code identity. Row sets follow the namespace rule until I2b: a built-in instance's code digest is empty, so its key carries no code identity yet, and an extractor change within one VAT version is served the old rows until the cache is cleared. Until every stored tier carries code identity, the namespace is the VAT version and nothing else, in a dev checkout as in an installed build: within one version no code, dependency or skill-text declaration change invalidates the cache, and a developer clears it (`vat cache clear`) when they want it cold. Rejected (owner ruling 2026-11-25, cache invalidation kept simple): a dev namespace digesting the checkout path, the parse-facts shape and the skill-text declaration (`skillTextDeclarationDigest`), and a namespace digesting the resolved dependency versions, which separated what a developer can clear and grew the namespace's inputs past the version. *Amended 2026-11-28:* an adopter map's code changes without a VAT version, so its row sets carry a digest of the map's code and import closure as a key column (I2b realized for that map), and changing one map misses only that map's rows; built-in maps keep the namespace rule. Rejected: folding adopter map code into the namespace, which would let one adopter map's edit invalidate every row of every map.
- **Each run gets its own database: only the needed relations, rows restricted to the bound tree's extent; an unhydrated relation does not exist there,** so a statement reaching it refuses. With a store open, the row-set tables a statement names are served write then copy: the data stage first writes every row set it extracted, then each named table is copied inside SQLite for every routed `facts` pair, found in the `row_set_keys` ledger by its whole identity and checked there in the copy's transaction. With no store, they are hydrated from the run's own rows. One relation never mixes the two in one attempt. Rejected: an empty schema per relation in the answering database (allowed in a planning database that never answers); an authorizer, which cannot gate rows; TEMP views (I7); hydrating a row-set table's rows into JS on a hit, which decodes rows no in-process consumer reads.
- **Extent derivation is full: every extent row is derived from the current tree's manifest, the per-file facts its content keys name, and the multi-file layer recomputed from those rows.** Per-file facts are reused from the store by content key, so a miss reads and extracts only the files whose key the store does not cover; nothing is copied forward from an extent of another tree. What trees share is storage: a write derives every row, then files them in groups named by a digest of their content, and inserts only the groups no stored tree holds ([`extent-groups.ts`](../../packages/projection-sqlite/src/extent-groups.ts)). Rejected: copying any extent row forward from a stored extent, and patching a stored extent by a diff against another tree; either needs a design that passes a blind review against submodules, ignored territory, `.gitignore` edits, non-local contributors, collected base trees and diff/read races. Rejected: re-deriving on every miss the per-file facts the store holds, which made a one-file edit cost a whole-tree extraction (was: extent derivation full until the incremental extent lands, any delta rejected before then; reuse by content key is not a delta, since no extent row survives from another tree).
- **One reader of the store per run, and no stored row decoded twice in a process.** Every population and lens of a run reads and writes the store through the run's one reader (`PopulationRun.stored`, `stored-reads.ts`); no other module reaches the port's `readBlobFacts`, `readExtent`, `readRowSets`, `writeBlobFacts`, `writeExtent` or `writeRowSets` (`local/fact-store-access-boundary`, its exemptions held both ways against the tree). The reader holds what it read of each content key per table (per reference form of `blob_references`; the two harness tables as one unit), and of each row set per table, each from one read: a later request reads only what it does not hold, with the ledger's presence in the same transaction (`FactStore.readBlobFacts`'s required `present`; for `FactStore.readRowSets`, a row set's entry in the answered map), and a key or row set found absent is forgotten whole and answered uncovered. A row-set read is of exactly the tables asked, so a caller that judges coverage names the instance's head table; a later read of another table (the imports `ts_imports` is built from) is an extending read. So no caller guesses its widest request up front: the query lane reads the AST forms, and a populating lens after it reads only the lexical ones. A tree is held from one read, and a wider extent request reads it again whole and counts as a repeat, since extent rows are not immutable: the claude-context lane asks first for the whole extent for its import roots. So does a write to a tree the store already holds: it merges the contexts another command filed there, which it can only read under its own write lock. A row decoded again from one store file while a store on it is open counts `store.rows.decoded.repeated` (a ledger in the projection-sqlite store module, one per file, shared by every open connection to it and dropped at the last close), asserted zero in every arm of the `vat validate` system tests, clean and edited, parent and checks child, and in the warm claude-context arms (`vat claude context`, and `vat resources query` running the claude-context lens). The ledger is kept only while something reads the counts (`workCountsObserved`: the counts dump, an in-process read, a test reset), so a production run pays nothing for it. Rejected: memoizing the store's reads beneath a second reader, which hides a second path rather than deleting it. The query lane's copy attaches the store through the port's required `attachedTo` (its target typed by what an attach uses, `StoreAttachTarget`, so the port names no SQLite module): every wrapper of the port forwards it or does not compile, and a test double with no database file refuses it. Rejected: refusing a wrapper at run time (`instanceof` on the backend's class), which compiled a wrapper that dropped the copy and failed only when a hit ran. *Not covered:* the parent and its checks child are separate processes, so the same rows decoded once in each are not a repeat (a tracked cost, `known-defects.md`); the query lane's child decodes no lexical reference and copies them inside SQLite instead.
- **TypeScript facts come from per-file syntax.** Rejected: a per-tsconfig Program. The syntax is parsed by TypeScript's `createSourceFile` from a copy of `lib/typescript.js` (the 6.0.x line) vendored as a generated CommonJS file in `resources` and loaded only through `vendored-typescript.ts`, so the parser's identity is the VAT version. Each file is parsed under a fixed name per variant, so no stored fact depends on a path. The same copy parses tsconfig files (in the parse worker) and resolves modules: one TypeScript. Module-resolution inputs come from TypeScript's config parser (`parseJsonConfigFileContent`, `matchFiles`) over git content, never a Program.
- **Routability is a traversal rule in `resources`:** the link walker follows links only out of matching members. Rejected: membership or routing making a file traversable.
- **Store off is one flag/env pair.** Rejected: a second control.
- **The store is single-host; liveness is judged by process.** A foreign or unreadable lease means alive; a move or restore clears leases. Rejected: wall-clock leases.
- **CI gates on work counters; time is compared relatively.** Rejected: millisecond ceilings.
- **An instance named in `resources.extractors` that examined nothing is an error (`CONFIG_INVALID`, a command refusal before any statement runs), with a per-instance `allowEmpty`. "Examined" counts its statically routed paths in the bound extent, from the extent unhydrated, on every run that demands the instance** (a statement names one of its relations). Rejected: a warning for an instance that routes nothing; checking the instance's emptiness on every run, which makes a run that names no data relation pay for routing it never uses. An `include` glob that matches no path it could route (a `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file outside `node_modules`) while the instance routes other paths is a `DATA_INCLUDE_GLOB_INERT` warning naming the glob, even when the defaults route the others, and `allowEmpty` excuses it too. Amended from `CONFIG_INVALID`: an adopter's fixture tree, built for one check, lacked a file another check's glob routes, and refusing every statement made the tree unqueryable while every other routed file could answer. `vat resources check` reports the warning on every run without `--check`, whatever its statements name, and under `--check` only when that check names a relation of the instance: a match of each glob against the realized paths it already holds, with no file read; `vat resources query`, which reports no finding of its own, writes it to stderr only when its statement names a relation of the instance.
- **A data defect in routed input fails the run, as one finding per file.** Every relation of the instance answers from the pairs that have rows, and each `defective` or `refused` pair is one `DATA_FILE_NO_ROWS` error finding at its path, naming its state, code and remedy, in every `query` or `check` run that names a relation of the instance or a relation a resolve step derives from it (`workspace_*`, `tsconfig_*`); the finding fails the run, and every other check keeps its own findings. A pair is `defective` when the bytes or the file decide the failure and `refused` when this run decided it, as [the pair codes](../validation-codes.md#data-instance-codes) define each state and list which code is which; neither is stored, so a refused pair is retried next run, and it fails the run too, because the run could not read it and its green would not cover it. `data__routes` lists every pair's state and code. A resolve step's consumed set is its declared reads: a declared pair with no rows is the step's own rule to settle (the workspace step marks a member's row with a condition and refuses its relations for a root input), never read as absent data. Reversed by owner ruling: this decision first refused every statement naming a data relation while any routed pair had no rows (`INPUT_UNREADABLE`, or `RUN_INCOMPLETE`). One broken file then blinded every data check in the repo, including checks over files it has nothing to do with; the loudness now lives in that file's own finding instead. Rejected: a warning (I1), which lets a broken file pass; counting only the pairs a statement's rows happen to reach, which a statement cannot know before it runs.

**Reopening:** only a lab record or a new invariant violation, never preference.

## Non-goals

Sharing a store across machine kinds (for example a Windows runner and an Ubuntu runner); replay of
past trees. Restoring a store onto another machine of the same kind is in scope. *Amended
2026-11-19; was "Cross-host or container-shared stores"; see
[Amendment 2026-11-19](#amendment-2026-11-19-content-identity-per-source).*

## Deferred

P3 governs only detail beyond the bound row sets; limit defaults come from the lab (Measure), the parse pool's recorded in [Parse Limits](./fact-extractors-limits.md) and the extractors' still open; an off-Linux network-fs probe; storing key-determined limit outcomes (the output and input caps) under their limit, except an adopter map's, which are stored under its row set's key, until which they are per run like the rest ([register](./fact-extractors-hazard-register.md): `Cost: key-determined parse-limit breaches`); supervising the parse pool off the main thread, until which the heap sampler and the wall-clock timer run on the parent's event loop and a parent blocked past the stall-to-crash window lets V8 stop a worker first (register: the process-wide heap flag row); serving a population's held pairs from the store around a refused one, until which one refusal re-derives the whole population every run while it persists, counted and named as `store miss: N refused pair(s)` ([register](./fact-extractors-hazard-register.md): `A check or query answers at exit 0 over a corpus missing a file`, its store-hit clause).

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
  every file from disk. So for a tracked file checked out with converted line endings, a run with the store
  reads git's text and a run without it the disk's: accepted, by the same ruling. Rejected: SHA-256 of a member's disk bytes beside its object id; reading a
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
  separated by the CI cache's own key and the extent key's root id. Stored-reduce and map rows carry
  no root, so the root never separates them: within one store, they are separated by the cache
  namespace and the runtime an adopter map's row set names; a built-in instance's names none, a bound the
  [register](./fact-extractors-hazard-register.md) accepts. I2's runtime tuple is the one
  input that can change facts for the same bytes. Rejected: a host-bound store, which forbids CI
  cache restore for no soundness gain.

Built: rule 4 of the content-identity decision, as one admission per VAT process run (`RunContext`, `RunPopulation`, and
registry views per phase; see [content keying](./content-keying-and-git.md)), for `vat validate`,
`vat verify`, `vat resources validate`, `vat skills validate`, `vat resources scan`, and the build
lanes `vat skills build`, `vat skills package`, `vat claude plugin build`, `vat skill test run` and
`vat rag index` (each opens its run before skill discovery, so a file on disk is read once);
`vat audit` and `vat ard emit` are not covered yet. Store hydration is built for the
resources view: on a warm store hit each member is admitted from its stored blob facts
(`stored-admission.ts`) with no read, hash or parse; skill discovery and the skills phase are served
from stored `skill_text` facts (`skill_text_facts`, `skill_text_matches`), which the markdown parse
job computes beside the other markdown blob facts, with a per-file fallback that reads and scans a
file the store does not serve, counted as `skillText.storeMiss`. Built: snapshot members keyed by
object id and read from git's object store in the cached validation lanes (I2a, amended
2026-11-24), and the build lanes reading every file from disk through the run's content cache (I2a,
amended 2026-11-26). Not built: incremental repopulation, and I2's runtime tuple in the parse-cache
and blob keys (a namespace carries the VAT version only); for a built-in
instance's row sets, the extractor's code identity, the contract module's identity and the runtime
tuple (a [register](./fact-extractors-hazard-register.md) row).

## Amendment 2026-11-28: map and reduce

By owner ruling, the fact store is stated as a map and a reduce
([The shape: map and reduce](#the-shape-map-and-reduce)). The clauses it changes, each amended in
place: the vocabulary (a row set's identity for an adopter map), P4 (the adopter map contract is the
real second extractor, built after the stored reduces), I5 (a stored reduce is pure over its recorded
calls; an adopter map is pure over its tree or text, its parameters and
its code, never its path), I6 (a stored reduce persists rows and key-determined refusals only), I9
(adopter maps and code reduces load only when named and demanded; a stored hit, validation included,
loads no TypeScript), I10 (derived relations come under it as stored reduces), I11 (the extractor
contract is the map contract, on one parse per kind shared by VAT's maps or a parser map's
consumers), the settled decisions on one file feeding several extractors, on a row set's key columns
and its identity, on cross-file facts and on the cache namespace, and the per-file purity ruling (an
adopter map's rows also depend on its code and parameters, which its key carries). I0 is amended to
hold at any root and on any machine sharing the store, within the register's accepted bounds, with
[Soundness](#soundness-a-served-answer-equals-a-cold-recompute) as its enforcer for stored answers.
New: I12 (adopter map output is derived facts, bounded). The new hazards are rows in the
[register](./fact-extractors-hazard-register.md). *Amended 2026-12-29:* the amendment let a map's parameter
come from a relation; the API as approved states every parameter in config, and a map imports a vocabulary
held in source. Everything marked planned stays planned until the change that builds it proves its enforcer red, per the rule below.

## How this ADR changes

- **Implementation is the oracle.** When a build step finds a clause wrong or unbuildable, that step's
  PR amends this ADR in the same change, and names the amendment under its own heading in the PR body.
- **A new hazard becomes a row in the [hazard register](./fact-extractors-hazard-register.md),** not a
  new rule here.
- **A changed Settled decision keeps its old choice as the new rejected alternative,** with the reason.
- **Review covers the amended clause together with the code that proved it.**
