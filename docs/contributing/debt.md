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
- **Where:** most shipping source files that touch the disk import `node:fs` themselves; only the
  `utils` io module counts every operation it makes (the `io.*` work counters), and the content
  cache, realizations and the link-chain walk count their own. Network calls are not counted
  anywhere.
- **Survives:** one I/O module in `utils` that counts every operation.
- **Removed by:** the one-I/O-path migration (`utils/io`).
- **Effort:** L.

### Real-path containment is computed in several places
- **Where:** `isUnderRoot` (`utils/src/io/fs/path-containment.ts`) is the relation; these compare real
  paths with their own code: `isUnderSource` (`cli/src/commands/claude/plugin/tree-copy.ts`),
  `hostResolution` (`resources/src/projection/contributors/filesystem-extent.ts`), `containsPath`
  (`utils/src/io/fs/cache-root.ts`, a lexical prefix before `isUnderRoot`), and the outside-root
  test in `resources/src/projection/content-cache.ts`.
- **Survives:** `isUnderRoot` / `treeContainment`.
- **Removed by:** moving each caller onto the relation. **Effort:** S each.

### Two web caches
- **Where:** `resources/src/external-link-cache.ts` (link-check verdicts) and `ContentCache` in
  `resources/src/content-cache.ts` (fetched bodies), exported but with no production constructor.
- **Survives:** the external-link cache, as the one web cache.
- **Removed by:** deleting `ContentCache` and its export. **Effort:** S.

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

### Library I/O inside the io module is counted once at its edge
- **Where:** libraries called from io primitives do I/O that io counts once per call, not per
  operation:
  - `@vibe-validate/git` (`utils/src/io/git/primitives.ts`: git spawns, the snapshot's processes);
  - `which` (`utils/src/io/process/primitives.ts`, `whichSync`: the PATH search);
  - `adm-zip` (`utils/src/io/archive/primitives.ts`, `zipOfLocalFolder`, behind `zipOfDirectory`:
    `addLocalFolder` lists and reads a whole tree);
  - `tar` (`utils/src/io/archive/primitives.ts`: parses bytes it is handed, and counts nothing);
  - Node's resolver under `utils/src/io/resolve/primitives.ts`;
  - the vendored TypeScript build (`resources/src/vendor/typescript.cjs`, generated, `ts.sys`
    unused).
- **Survives:** the libraries.
- **Removed by:** nothing planned. **Effort:** M.

### Two names for the purpose-taking fs operations: outside and outsideFs
- **Where:** `outside` (`utils/src/io/outside.ts`, the published name, `outside.readFileSync(purpose,
  path)`) is a frozen copy of `outsideFs` (`utils/src/io/fs/primitives.ts`), which the io module's
  own files call directly (`cache-root.ts`). One operation, two spellings to search for.
- **Survives:** one of them, picked by the enforcement change, which judges a purpose call by its
  spelling.
- **Removed by:** that change moving every caller onto the survivor. **Effort:** S.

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
- **Where:** a parse thread hands its io tally over with every reply (`reply` in
  `resources/src/parse-worker.ts`). At shutdown it replies only when it has parse timings to hand
  over (`readThreadTiming()` not `null`); with none, the io made since its last reply, and a tally
  kept from a reply that could not be posted, are dropped.
- **Survives:** the tally on every reply.
- **Removed by:** answering every shutdown request, timings or not. **Effort:** S.

## Caching

### Stored schema verdicts use their own key instead of recorded calls
- **Where:** `resources/src/stored-data-verdicts.ts` keys a verdict on a schema-set digest built by
  the schema loader; every other stored reduce keys on its recorded calls
  (`resources/src/projection/stored-reduce.ts`).
- **Survives:** recorded calls.
- **Removed by:** moving schema loading under the synthetic root and onto recorded calls.
  **Effort:** L.
