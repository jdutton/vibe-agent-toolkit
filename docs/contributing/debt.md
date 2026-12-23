# Debt: two ways to do one thing, noticed and not yet removed

VAT keeps one way to do each thing (the tenets `one-good-way` and `delete-the-old-path`, and the
drift class "two contracts for one thing" in [`drift-classes.md`](drift-classes.md)). When a review
or a session finds a second way that the change which found it cannot remove, it goes here.
**Delete an entry in the commit that removes the duplicate.** Do not mark it done or move it to a
list: git holds the history.

An entry that gives a wrong answer today is a defect, not debt: it goes in
[`known-defects.md`](known-defects.md). Debt is a duplicate that still behaves, but costs a second
place to change, a second thing to test, or a second answer waiting to diverge.

Each entry names the thing done twice, every place that does it, which one survives and why, what
removes the rest, and an effort (**S** under about an hour, one package; **M** more; **L** needs a
design). No session logistics, dates, commit ids, issue numbers or names of people, adopters or
companies. Line numbers drift: search for the symbol.

## Filesystem and I/O

### File I/O is done directly in most of the code, not through one counted module
- **Where:** every entry of `IO_BOUNDARY_TEMPORARY`
  (`packages/dev-tools/src/io-boundary/temporary-entries.generated.ts`): a shipping file outside the
  io module that still uses a member of the I/O set (`packages/dev-tools/src/io-boundary/io-set.ts`).
- **Survives:** the `utils` io module (`@vibe-agent-toolkit/utils/io`, `/git`, `/process`,
  `/crawl`, `/archive`, `/net`).
- **Removed by:** migrating each file and deleting its entries; the list is deleted when it is empty.
  **Effort:** L.

### Real-path containment is computed in several places
- **Where:** `isUnderRoot` (`utils/src/io/fs/path-containment.ts`) is the relation; these compare real
  paths with their own code: `isUnderSource` (`cli/src/commands/claude/plugin/tree-copy.ts`),
  `hostResolution` (`resources/src/projection/contributors/filesystem-extent.ts`), `containsPath`
  (`utils/src/io/fs/cache-root.ts`, a lexical prefix before `isUnderRoot`), and the outside-root
  test in `resources/src/projection/content-cache.ts`.
- **Survives:** `isUnderRoot` / `treeContainment`.
- **Removed by:** moving each caller onto the relation. **Effort:** S each.

### Process-lifetime memos beside per-run state
- **Where:** the project-root walk memo (`utils/src/io/fs/project-utils.ts`, reset by
  `resetProjectRootCaches`) and `RESOLVED_ROOTS` (`utils/src/io/place/root-store.ts`, the
  spellings of each root `resolvedRootSpellingsOf` resolved) live for the process; the git snapshot and link-chain
  memos are scoped.
- **Survives:** a per-run scope.
- **Removed by:** moving the memo into the run scope and deleting the reset. **Effort:** M.

### Two in-root tests: the place classifier and isUnderRoot
- **Where:** `classifyPlace` (`utils/src/io/place/classify.ts`) decides inside/outside lexically
  against a root's named and real spellings, for counting only. `isUnderRoot`
  (`utils/src/io/fs/path-containment.ts`) decides it on real paths, for sinks. They differ on the
  root itself, on links outside the guarded walk, and on paths spelled in neither of the root's
  spellings.
- **Survives:** decided by the refusal stage.
- **Removed by:** that stage. **Effort:** M.

### Purpose counters beside io totals
- **Where:** `content.read`, `schema.files.read`, `parse.refused.inputCap.read`, `fs.stat` and
  `fs.lstat` (`utils/src/work-counters.ts`) count, for their purpose, operations that `io.fs.*` also
  counts. They do not count alike: a purpose counter counts one per file, while `io.fs.reads`
  counts every read a `CountedReader` makes, one per chunk.
- **Survives:** both, by ruling: the purpose counters answer "which layer read", `io.*` "how much
  I/O".
- **Removed by:** a ruling that one question is no longer asked. **Effort:** S.

### Library I/O inside the io module is counted and timed once at its edge
- **Where:** libraries called from io primitives do I/O that io counts, and times, once per
  call, not per operation:
  - `@vibe-validate/git` (`utils/src/io/git/primitives.ts`: git spawns, the snapshot's processes);
  - `which` (`utils/src/io/process/primitives.ts`, `whichSync`: the PATH search);
  - `adm-zip` (`utils/src/io/archive/primitives.ts`, `zipOfLocalFolder`, behind `zipOfDirectory`:
    `addLocalFolder` lists and reads a whole tree);
  - `tar` (`utils/src/io/archive/primitives.ts`: parses bytes it is handed, and counts nothing);
  - Node's resolver under `utils/src/io/resolve/primitives.ts`;
  - the vendored TypeScript build (`resources/src/vendor/typescript.cjs`, generated): VAT reads no
    `ts.sys`, but loading the build makes one, which stats its own file name once per thread (not on
    Windows) and reads `TSC_*` variables, uncounted;
  - `proxy-agent` (`utils/src/io/net/primitives.ts`): each request is counted and timed once, but what
    the library does to reach a proxy is not counted on its own: the CONNECT or SOCKS exchange, the
    download of a PAC file and the reads of the proxy variables.
- **Survives:** the libraries.
- **Removed by:** nothing planned. **Effort:** M.

### zipOfLocalFolder counts two operations at one place and no bytes
- **Where:** `zipOfLocalFolder` (`utils/src/io/archive/primitives.ts`) counts one `io.fs.readdir`
  at the folder's place and one `io.fs.reads` for the whole tree `adm-zip` lists and reads; it
  counts no `io.fs.readBytes`, and the reads take no place of their own. Every other read
  primitive counts one read per chunk, its bytes, and the place of the file read.
- **Survives:** the per-operation counting of the other primitives.
- **Removed by:** walking the folder through the io primitives and handing `adm-zip` the bytes
  (`addFile`), so each file's read is counted where it lands. **Effort:** S.

### Two answers for a VAT package outside the root
- **Where:** `classifyPlace` (`utils/src/io/place/classify.ts`) counts a path under
  `node_modules/@vibe-agent-toolkit/` inside the root as `vatInstall`, but outside it only a path
  under VAT's own install directories (`vatInstallDirectoriesOf`: the scope directory utils sits
  in). Under pnpm each package has its own scope directory in the store
  (`.pnpm/@vibe-agent-toolkit+<name>@<version>/node_modules/@vibe-agent-toolkit/`), so a sibling
  VAT package read there counts as `package`.
- **Survives:** one rule for a VAT package wherever it is installed.
- **Removed by:** deciding `vatInstall` by the scope segment outside the root too, or listing every
  sibling's scope directory. **Effort:** S.

### A parse thread's io reaches its parent only with a reply
- **Where:** a parse thread hands its io (counts, and times when timed) over with every reply (`reply` in
  `resources/src/parse-worker.ts`). At shutdown it replies only when it has parse timings to hand
  over (`readThreadTiming()` not `null`); with none, the io made since its last reply, and the io
  kept from a reply that could not be posted, are dropped.
- **Survives:** the io on every reply.
- **Removed by:** answering every shutdown request, timings or not. **Effort:** S.

### Parser modules are not pure zones yet
- **Where:** only the stored-reduce subjects (`packages/dev-tools/src/io-boundary/reduce-subjects.cjs`,
  verified against the step modules' imports) are closure-checked. The parser modules loaded by
  `resources/src/parser-loader.ts` are not. Their closures reach `parse-timing.ts`,
  `vendored-typescript.ts`, `VatError` through the `utils` root barrel, `parse5`
  (`html-link-parser.ts`) and `marked` (`projection/claude-memory.ts`).
- **Survives:** pure zones derived from the parser loader.
- **Removed by:** the parser-zones change. **Effort:** M.

### Shipped test support does raw I/O
- **Where:** `utils/src/testing.ts`, `utils/src/testing/*` and `utils/src/test-helpers.ts` use
  `node:fs` and `node:child_process` directly and are outside the io-boundary scan, which refuses a
  shipping file that loads one of them.
- **Survives:** both; test support is never reached from a run.
- **Removed by:** moving test support onto the io module, if its counts are ever wanted.
  **Effort:** M.

### The ESLint plugin lists its rule directory
- **Where:** `packages/utils/eslint/index.cjs` reads its `rules/` directory with `readdirSync`
  when ESLint loads it; the plugin runs inside ESLint and is outside the io-boundary scan.
- **Survives:** the plugin.
- **Removed by:** a generated rule index. **Effort:** S.

### Process-wide hooks reached through globalThis or process (permanent exception)
- **Where:** `utils/src/work-counters.ts` (a test-setup flag on `globalThis`),
  `utils/src/errors/suppressed-faults.ts` (a registry on `globalThis`),
  `utils/src/io/place/counting-window.ts` (the counting window on `globalThis`),
  `resources/src/projection/io-window.ts` (the lab io window), `resources/src/parse-collector.ts`
  (`globalThis.gc`), `utils/src/terminating-signals.ts` (`process.kill` on itself),
  `cli/src/bin.ts` (`process.chdir`) and `cli/src/utils/sqlite-experimental-warning.ts` (patches
  `process.emitWarning`).
- **Survives:** each, as listed in `IO_BOUNDARY_PERMANENT`
  (`packages/dev-tools/src/io-boundary/permanent.ts`).
- **Removed by:** nothing planned. **Effort:** S.

### Code loading by createRequire beside io/resolve (permanent exception)
- **Where:** the wrapper `packages/vibe-agent-toolkit/bin/vat` resolves the cli with `createRequire`,
  then loads it with an `import()` of the path it found.
- **Survives:** the wrapper's own load. **Removed by:** io/resolve. **Effort:** S.

### Worker threads outside the io module (permanent exception)
- **Where:** `node:worker_threads` in `resources/src/parse-{pool,worker,cache,collector,timing}.ts`.
- **Survives:** the parse pool; its file I/O goes through io, and its counts and times return in `WorkerIo`.
- **Removed by:** nothing planned. **Effort:** M.

### SQLite files opened outside the io module (permanent exception)
- **Where:** `node:sqlite` `DatabaseSync` in `projection-sqlite/src/run-database.ts` and `store.ts`,
  counted by `store.*` and `hydration.*`.
- **Survives:** the store's counters.
- **Removed by:** an io/sqlite open primitive. **Effort:** S.

### Output written by writeSync outside the io module (permanent exception)
- **Where:** `cli/src/utils/output.ts` writes stdout and stderr with `node:fs` `writeSync`.
- **Survives:** the one stdout writer. **Removed by:** nothing planned. **Effort:** S.

### LanceDB's native addon does its own I/O (permanent exception)
- **Where:** `@lancedb/lancedb` in `rag-lancedb/src`.
- **Survives:** the addon. **Removed by:** nothing planned. **Effort:** L.

## Network

### External checks have no limit on simultaneous requests to one host
- **Where:** `resources/src/external-link-validator.ts` starts every link not in the cache together, so
  many 429s from one host are also retried together. The 429 retry in `utils/src/io/net` waits for each
  request alone.
- **Survives:** one limit for each host, which a 429 slows for every request to that host.
- **Removed by:** adding that limit. It is the next thing to fix here. **Effort:** M.

### A caller cannot see which site finally answered
- **Where:** a redirect to a sign-in page that answers 200 reads as success in
  `resources/src/external-link-validator.ts` and in `fetchAuthenticated`
  (`resources/src/link-auth-content-fetch.ts`).
- **Survives:** `fetch` in `utils/src/io/net`, which knows the last hop.
- **Removed by:** returning the origin that finally answered, and judging by it. Origin only: a full URL
  may be signed. **Effort:** M.

### A PAC script that never returns hangs VAT
- **Where:** `proxy-agent`, called in `utils/src/io/net/primitives.ts`, runs the operator's PAC script on
  the main thread. While it runs no timer can fire, so `connectTimeoutMs` does not end it.
- **Survives:** the library, and the time limit on everything else about a request.
- **Removed by:** running the script where it can be stopped, such as a worker thread. **Effort:** M.

## Caching

### Stored schema verdicts use their own key instead of recorded calls
- **Where:** `resources/src/stored-data-verdicts.ts` keys a verdict on a schema-set digest built by
  the schema loader; every other stored reduce keys on its recorded calls
  (`resources/src/projection/stored-reduce.ts`).
- **Survives:** recorded calls.
- **Removed by:** moving schema loading under the synthetic root and onto recorded calls.
  **Effort:** L.
