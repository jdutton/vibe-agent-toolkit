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
  content cache, realizations and the link-chain walk count what they do. Child processes other
  than git, network calls and Node module resolution are not counted anywhere.
- **Survives:** one I/O module in `utils` that counts every operation.
- **Removed by:** the one-I/O-path migration (design in progress).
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
  `resetProjectRootCaches`) lives for the process; the git snapshot and link-chain memos are scoped.
- **Survives:** a per-run scope.
- **Removed by:** moving the memo into the run scope and deleting the reset. **Effort:** M.

### Three names import from two places
- **Where:** `fsFaultOf`, `isPathAbsentError` (`utils/src/errors/errno-table.ts`) and
  `TextTooLargeError` (`utils/src/text-content.ts`) are exported by the `utils` root and again by
  `utils/io`, as they were by the old `./fs`.
- **Survives:** one home per name, decided when the I/O module takes over error mapping.
- **Removed by:** dropping the second export and moving its importers. **Effort:** S.

## Caching

### Stored schema verdicts use their own key instead of recorded calls
- **Where:** `resources/src/stored-data-verdicts.ts` keys a verdict on a schema-set digest built by
  the schema loader; every other stored reduce keys on its recorded calls
  (`resources/src/projection/stored-reduce.ts`).
- **Survives:** recorded calls.
- **Removed by:** moving schema loading under the synthetic root and onto recorded calls.
  **Effort:** L.
