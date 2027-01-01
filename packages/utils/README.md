# @vibe-agent-toolkit/utils

Cross-platform primitives for Node tooling that has to run correctly on both Windows and Linux — safe command execution, hardened process spawning, path normalization, and git introspection.

Projects building skills and agent tooling with the vibe-agent-toolkit write exactly this kind of Node code and hit exactly these platform potholes: `.cmd` shims that need a shell on Windows, 8.3 short paths from `tmpdir()`, backslash-versus-forward-slash comparisons, and `import()` of an absolute path failing on Windows without a `file://` URL. This package is the shared answer.

**Node-only.** Requires Node >= 22. See [Runtime support](#runtime-support).

## Installation

```bash
bun add @vibe-agent-toolkit/utils
```

## Import narrowly

Every area has its own subpath. Import the one you need.

The package declares two modules with side effects, `crawl-timing` and `yaml/library`, so a modern bundler will tree-shake unused code out of the `.` barrel — importing `safePath` from `.` and from `./path` produce near-identical bundles. **Subpaths are not primarily a size optimization.** What they control is what your build has to *resolve* and what your module graph *reaches*. A narrow entry reaches only what it needs.

**The `.` barrel reaches no third-party package at all.** Every domain that carries a dependency — directly or transitively — is a subpath: `./crawl`, `./git`, `./process`, `./yaml`. That is asserted by equality in `test/subpath-purity.test.ts`, so the barrel cannot silently regain one. It still reaches `node:fs` and friends, so it is Node-only; what it does not do is make a consumer of `safePath` install a template engine.

The last two columns are the ones that matter when choosing. **"Resolves with zero deps installed?"** is the sharper of the two: it separates an entry that is merely *heavy* from one that is *unbuildable* in an environment where the package's third-party dependencies are absent or unresolvable.

| Subpath | Contents | Node builtins reached | Third-party | Resolves with zero deps installed? |
|---|---|---|---|---|
| `./path` | `safePath`, `toForwardSlash`, `toForwardSlashAnyPlatform`, `toNfc`, `isAbsolutePath`, `isAbsoluteAnyPlatform`, `hasParentTraversalSegment`, `relativeEscapesRoot`, `isSingleFsSegment`, `toAbsolutePath`, `getRelativePath`, `issueLocation`, `nodeModulesAbove` | `path` only | — | **yes** |
| `./recorded-calls` | `createCallRecorder`, `encodeCalls`, `decodeCalls`, `callsDigest`, `firstChangedCall` — record what one computation asked and what it was told, so a stored result is kept while every recorded answer still holds (see [Memoising a computation over its recorded calls](#memoising-a-computation-over-its-recorded-calls)) | `crypto` (the digest; no I/O) | — | **yes** |
| `./reduce-outcomes` | `SUBJECT_OUTCOMES`, `ROOT_DEPENDENCE_ORDER` — the two enumerations of the stored-reduce outcomes dump, declared once so the dump's schema and the lab's reader of it agree | **none** | — | **yes** |
| `./worker-io` | `ioIsTimed`, `deferWorkerIo`, `takeWorkerIo`, `giveBackWorkerIo`, `settleWorkerIo` — how a parse thread's io counts and times reach the thread that started it. Lint refuses an import of it to every file of this repo but the parse pool and its worker | `path` only | — | **yes** |
| `./text` | `compareCodeUnits` (machine-independent string order, also on the barrel), `decodeTextContent` — the one bytes-to-text seam for content (a name's exact decode is on the barrel only): BOM-announced UTF-8/UTF-16LE/UTF-16BE/UTF-32LE/UTF-32BE, BOM stripped, UTF-8 assumed otherwise; reports the encoding, whether it was a BOM fact or an assumption, and how many U+FFFD the decode substituted. `TextTooLargeError` (code TEXT_TOO_LARGE) when the engine refuses a string that long | **none** | — | **yes** |
| `./zod` | `ZodTypeNames`, `getZodTypeName`, `isZodType`, `unwrapZodType`, `isZodOptional`, `isZodNullable` | **none** | — | **yes** |
| `./glob` | `isGlob`, static base extraction, magic remainder | `path` only | — | **yes** |
| `./io` | `normalizePath`, `normalizedTmpdir`, `mkdirSyncReal`, `mkdirSyncRealAs`, `resolveFromImportMeta`, `dynamicImportPath`, `fillPathSpellings`, `pathSpellingFrom`, `DirectorySpellingIndex`, `spellingWalkRoot`, `fillRealpaths`, `realpathRowFrom`, `FsLookupCache`, `readTextContent`, `readTextContentSync`, `foldsCase` (the one case probe: an entry inside the root looked up in the other case; the platform default when it cannot decide), `contentAnswer` (sha256 of a file's bytes, null when absent, for a recorded call over an input outside git content), `readDecodableBytes` (refuses a file past its caller's required size refusal, then past `MAX_DECODABLE_BYTES`, by fstat, before reading it), `exceedsDecodableLength`, `MAX_DECODABLE_BYTES`, `resolveAssetReference` (paths and npm bare specifiers), `NON_BARE_SPECIFIER_RE` (the one path-or-package predicate), `NON_ABSOLUTE_ANY_PLATFORM_RE` (not absolute in any platform's form), `findProjectRoot`, `findConfigFile`, `findNodeWorkspaceRoot`, `resetProjectRootCaches`, `symlinkCapability` / `createSymlink` / `createSymlinkAsync` (the sanctioned symlink creation, for tests), the counted fs operations (`stat`, `lstat`, `readdir`, `readFileSync`, `writeFile`, `mkdir`, `rm`, `rename`, `openForReading` and the rest, each counted in the io work counters by operation and by place) and `outside` (the same operations, each with a required `IoPurpose`), `homeDirectory`, `modelCacheDirectory` (where downloaded embedding models are kept), `tempDirectoryName`, `currentDirectory`, `changeDirectory`, `resolvePackage`, `libraryCall` (one counted, timed call into a library that does its own I/O), `operatorUserName`, and the VAT environment: its names (`ENV_NAMES`, `VAT_CACHE_DIR_ENV`, `EXTENT_SOURCE_ENV`, `REDUCE_OUTCOMES_ENV`) and its one reader and writer (`readEnv`, `setEnv`, `readOperatorEnv`, `envSnapshot`, `operatorEnvironment`) | `async_hooks`, `buffer`, `crypto`, `fs`, `fs/promises`, `module`, `os`, `path`, `timers/promises`, `url`, `util` | — | **yes** |
| `./testing` | `getTestOutputDir`, `getTestOutputBase`, `setupAsyncTempDirSuite`, `setupSyncTempDirSuite`, `removeScratchDir`, `createTempDir`, `removeTempDir`, `underTemp`, `tempDirTracker`, `scratchTmpdirEnv`, `registerScratchTmpdir`, `CANNOT_DENY_READS`, `tmpdirFoldsCase`, `buildHostileTree`, `HOSTILE_NAMES`, `overOutputRowsMarkdown`, `installFaultFs`, `injectedErrnoError`, `faultRuleOf`, `faultFsSpecOf`, `snapshotTree`, `diffSnapshots`, `subtree`, `detachGitEnv`, `INHERITED_GIT_ENV`, `errnoError`, `atLeastTierTimeout`, `selfSignedCert` | `crypto`, `fs`, `fs/promises`, `module`, `os`, `path`, `url` | — | **yes** |
| `./yaml` | the YAML library as VAT uses it, its expressions compiled before a file is read; `updateYamlIn`, `verifyConfinedYamlEdit` — byte-surgical YAML edits | **none** | `yaml` | no — needs `yaml` |
| `./process` | `safeExecSync`, `safeExecResult`, `safeExecFromString`, `isToolAvailable`, `getToolVersion`, `hasShellSyntax`, `CommandExecutionError`, `spawnHardened`, `spawn`, `spawnSync`, `openChildOutput`, `startWorker`, `writeOutput`, `STANDARD_OUTPUT`, `REPORT_OUTPUT`, `whenStandardInputEnds`, `shouldUseShell`, `windowsShellQuote`, `buildWindowsShellLine`, `resolveShellCommandToken`, `isPathLike`, `makeStdioBlocking`, `describeStdioBlocking`, `TERMINATING_SIGNALS`, `isTerminatingSignal`, `reRaiseSignal`, `handleTerminatingSignals`, `REPEAT_SIGNAL_WINDOW_MS`, `observeContinueSignal`, `installSqliteWarningFilter`, `killProcessTree`, `spawnHeadlessClaude`, `assembleClaudeArgs`, `killAllActiveClaudeChildren`, `resolveAuth`, `probeAuthStatus`, `AuthPreflightError`, `applyDeclaredEnv`, `buildForwardedEnv`, `formatForwardedEnvLine`, `isProtectedName`, `protectedEnvNames`, `parseStreamJsonTranscript`, `detectInvocationFromTranscript` | `child_process`, `path`, `stream`, `worker_threads` | `which` | no — needs it |
| `./git` | `runGit`, `runGitOrThrow`, `runGitBytes`, `OBJECT_READ_ENV` (set for every read of git's object store by name: no replace ref answers), `gitNoAnswerFor`, `gitNoAnswerError`, `gitSnapshotFailureOf`, `gitSnapshotError`, `gitChangedFiles`, `gitFindRoot`, `gitLsFiles`, `gitLsOthers`, `isGitIgnored`, `whetherShips`, `whetherEachShips`, `shippingRefusalText`, `shippingRefusalWords`, `shippingFindings`, `loadGitignoreRules`, `GitTracker`, `gitTreeSnapshot`, `peekGitTreeSnapshot`, `withGitSnapshotCache`, `gitTreeKey`, `freshGitTreeKey` (the store key, Git LFS pointers included), `gitSnapshotAbsentEntries`, `openGitObjectReaders`, `GitObjectMissingError`, `GitObjectReadError`, `gitMembersOf`, `parseBatchHeader`, `frameBatchRecord`, `batchCheckOf`, `parseGitUrl`, `isGitUrl`, `nonInteractiveGitOverrides` | `async_hooks`, `buffer`, `child_process`, `fs`, `fs/promises`, `os`, `path`, `url` | `@vibe-validate/git`, `ignore`, `which` | no — needs all three |
| `./sqlite` | `openDatabase`, `openMemoryDatabase` (a database of the sqlite builtin: every open is counted and, with io timed, every statement timed); `holdSqliteLock`, `isSqliteContended`, `sqlitePrimaryResultCode` (a lock between processes that a killed one leaves free) | `async_hooks`, `fs`, `os`, `path`, `sqlite`, `url` | — | **yes** |
| `./net` | `fetch`, `NetError` - the one HTTP request, and `isKeyText` and `withoutKey` for whoever sends an API key (see [Network](#network--vibe-agent-toolkitutilsnet)) | `async_hooks`, `fs`, `http`, `https`, `net`, `os`, `path`, `tls`, `url` | `proxy-agent` (loaded, as `http`, `https` and `tls` are, by the first request, not by the import) | no: needs `proxy-agent` |
| `./crawl` | `crawlDirectory`, `crawlDirectorySync`, `crawlPathFilter`, `NEVER_CRAWL_GLOBS`, `BUILD_OUTPUT_GLOBS` | `fs`, `os`, `path`, `url` | `@vibe-validate/git`, `picomatch`, `which` | no — needs all three |
| `./expand` | `expandFilePattern` - the files a pattern names in one directory, ignored ones included (see [Pattern expansion](#pattern-expansion--vibe-agent-toolkitutilsexpand)) | `async_hooks`, `fs`, `os`, `path`, `url` | `glob` | no: needs `glob` |
| `./eslint` | the 22 ESLint rules that enforce everything above — see [ESLint rules](#eslint-rules--vibe-agent-toolkitutilseslint) | **none** | — | **yes** |
| `.` | the dependency-free pure entries above — path, text, zod, glob — plus the error vocabulary (`VatError`, the fs-fault classifier), the work counters, ordered async iteration, skill targets and the crawl-timing seam; it carries no `./io` names | `async_hooks`, `crypto`, `fs`, `fs/promises`, `module`, `os`, `path`, `url`, `util` | — | **yes** |
| `./package.json` | the manifest itself, for version reporting and resolution assertions | — | — | **yes** |

### Memoising a computation over its recorded calls

A computation that reads inputs git does not track (a gitignored file, a `node_modules` file) can be kept while none of those inputs moved. Ask through a recorder, answer file inputs with `contentAnswer` (the bytes, never an mtime or a size), and replay the recorded calls with `firstChangedCall` before reusing the stored result:

```ts
import { contentAnswer } from '@vibe-agent-toolkit/utils/io';
import {
  callsDigest, createCallRecorder, encodeCalls, firstChangedCall, type CallAnswers, type RecordedCalls,
} from '@vibe-agent-toolkit/utils/recorded-calls';

const answers: CallAnswers<'input'> = { input: (path) => contentAnswer(path) };
let stored: { calls: RecordedCalls<'input'>; key: string; result: string } | undefined;

export function resultFor(paths: readonly string[]): string {
  if (stored !== undefined && firstChangedCall(stored.calls, answers) === undefined) return stored.result;
  const recorder = createCallRecorder(answers);
  const result = paths.map((path) => recorder.ask('input', path) ?? 'absent').join('|');
  const calls = recorder.calls();
  stored = { calls, key: callsDigest(encodeCalls(calls)), result }; // `key` is what to store it under
  return result;
}
```

`outside()` records that something outside the root was asked, as one class whatever the spelling or count. Questions are the caller's spelling; the recorder does not interpret them.

Note `./zod` reaches nothing at all: it reads a schema's own definition rather than importing Zod, so it works on a schema from any installed copy of Zod 4.

`./crawl` is the only entry that reaches `picomatch`, and it is deliberately *not* folded into `./glob` — `./glob` is guarded as portable (`node:path`, no third-party), and directory crawling would break both halves of that guarantee.

The headless-agent names (`spawnHeadlessClaude`, `resolveAuth` and the rest) are on `./process`, not an entry of their own: spawning a headless agent goes through the process spawner, which costs `which`. Reachability is the criterion, not the import a module happens to write.

`./git` is the only published route to `runGit`. `safeExecSync`, `safeExecResult`, `getToolVersion` and `isToolAvailable` on `./process` refuse `git` outright and point here, so a caller that wants git gets the scrubbed environment by construction rather than by remembering to ask.

```typescript
// Reaches node:path and nothing else
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils/path';

// Reaches `which` — a real install cost, so it is its own entry
import { safeExecSync, spawnHardened } from '@vibe-agent-toolkit/utils/process';

// Reaches node builtins only — no third-party package, whatever you destructure
import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
```

`./package.json` is exported as well, so `require('@vibe-agent-toolkit/utils/package.json')` (or a `with { type: 'json' }` import) works for version reporting and "which build am I on?" resolution assertions instead of failing with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

Consumers who prefer a single seam over direct dependencies can re-export the subpaths they want from their own internal module. That pattern works well — just wrap the subpaths rather than the `.` barrel, or the narrowing is lost.

## Runtime support

This package targets **Node >= 22** and is not published for browsers. Most entry points reach `node:fs`, `node:child_process`, or `node:os`.

A guard test in `test/subpath-purity.test.ts` walks each entry's transitive source graph and enforces **both** of the table's last two columns:

- **Third-party reach** — the "Resolves with zero deps installed?" column. Every entry's expected third-party set is asserted exactly, so every **yes** row above is a tested claim rather than a documented intention, and adding a dependency to any entry is a deliberate, reviewed edit. The `.` row asserts `[]`, which is the load-bearing one: a dependency arriving on the barrel — through any module it exports, at any depth — reddens that assertion, and the fix is a new subpath rather than a longer expected list.
- **Builtin reach** — seven entries are held to a stricter contract still (`./recorded-calls` reaches `node:crypto` for its digest and nothing else, so no `node:fs` and no `node:os`): `./zod`, `./yaml`, `./text`, `./reduce-outcomes` reach **no Node builtin at all**, and `./path`, `./glob` reach **`node:path` and nothing else** — the one builtin every bundler shims.

That is an enforced invariant, not a browser-support commitment: there are no browser export conditions and no browser test lane. The guard exists so the property can't regress silently — it fails loudly if it cannot resolve a module, so it can't pass vacuously; `test/fixtures/dangling-import/` exercises that failure so the guarantee is demonstrated, not just claimed. If you add a new entry, add it to that test or nothing protects it.

`./eslint` is hand-written CommonJS rather than compiled TypeScript, so that walker cannot see it; `test/eslint/subpath-purity.test.ts` holds it to the same contract by walking its `require()` graph instead — no builtin, no third-party, and in particular never `eslint` itself.

## Available Utilities

### Zod Type Introspection

**Purpose**: Runtime type detection for Zod 4 schemas, whichever installed copy of Zod built them.

Reads the schema's own definition instead of an `instanceof` check, which fails when library and user resolve different copies of Zod. Essential for libraries that accept user-provided Zod schemas.

**Quick Example**:
```typescript
import { getZodTypeName, isZodType, ZodTypeNames } from '@vibe-agent-toolkit/utils/zod';
import { z } from 'zod';

const schema = z.string().optional();

// Get type name
const typeName = getZodTypeName(schema);
console.log(typeName); // 'optional'

// Check if matches expected type
if (isZodType(schema, ZodTypeNames.STRING)) {
  console.log('String type!');
}
```

**Available Functions**:
- `getZodTypeName(zodType)` - Zod's name for the type, or `undefined` for anything that is not a Zod 4 schema
- `isZodType(zodType, typeName)` - Check if type matches expected name
- `unwrapZodType(zodType)` - Unwrap optional/nullable to get inner type
- `isZodOptional(zodType)` - Check if type is optional
- `isZodNullable(zodType)` - Check if type is nullable

**Available Constants** (`ZodTypeNames`):
```text
STRING, NUMBER, BOOLEAN, ARRAY, OBJECT, ENUM,
OPTIONAL, NULLABLE, DATE, BIGINT, PIPE,
UNION, INTERSECTION, TUPLE, RECORD, MAP, SET,
FUNCTION, LAZY, PROMISE, and more...
```

**See**: [docs/zod-compatibility.md](https://github.com/jdutton/vibe-agent-toolkit/blob/main/docs/zod-compatibility.md) for the complete guide

**Zod version**: 4 (`^4.6.6`)

---

### Path strings — `@vibe-agent-toolkit/utils/path`

These always return forward slashes on every platform, so they are safe for comparisons, `Map` keys, globs, and display.

- `safePath.join()` / `.resolve()` / `.relative()` - forward-slash equivalents of the `node:path` functions
- `toForwardSlash()` - converter for a NATIVE path (fs, `path.*`, git output): converts only where the host separator is a backslash (win32); on POSIX a backslash is a filename character and is kept
- `toForwardSlashAnyPlatform()` - converter for AUTHOR-WRITTEN text (hrefs, globs, config values, CLI arguments, archive entry names): converts every backslash on every host. Never for a path read from disk — on POSIX it would turn the one file `docs/x\y.md` into a phantom `docs/x/y.md`
- `toNfc()` - Unicode-NFC normalizer for filename **comparison keys** (see the warning below)
- `toAbsolutePath()` - resolve a path relative to a base directory
- `getRelativePath()` - relative path between two absolute paths
- `isAbsolutePath()` / `isAbsoluteAnyPlatform()` - absolute-path predicates
- `hasParentTraversalSegment()` - detect `..` segments before using a caller-supplied path
- `relativeEscapesRoot()` - classify a root-relative path (`safePath.relative(root, p)`) as escaping the root: `..`, `../x`, or an absolute answer (Windows cross-drive). Lexical, for identities and reports; a sink asks `isUnderRoot()` instead
- `isSingleFsSegment()` - true when a caller-supplied NAME can only ever be one entry directly under whatever it is joined to (no separators, not `.`/`..`, no NUL, no drive spelling). `..cache` passes; `../victim` does not
- `issueLocation()` - format a `file:line`-style location relative to a project root

⚠️ **`toNfc()` produces a comparison key, never a path to open.** The same visible filename has two
Unicode encodings — precomposed NFC (`é` = `U+00E9`) and decomposed NFD (`e` + `U+0301`). They are
different strings, so `===`, `toLowerCase()`, `Map.get()` and `Set.has()` all call them different,
and `readdir` returns whichever form is on disk (commonly decomposed on macOS) while a markdown link
typed in an editor carries the composed one. Normalize wherever two such strings are **compared** —
a `Map` key derived from enumeration and queried from link text, a basename checked against a
directory listing. Do **not** normalize a path on its way to `fs.*`: macOS would not notice (its
lookup is normalization-insensitive), but on Linux the two forms are different byte sequences naming
different files, so opening the normalized form of a decomposed filename fails outright. That is why
this is a separate helper rather than something `safePath.resolve()` does.

### Filesystem — `@vibe-agent-toolkit/utils/io`

These return **OS-native** separators, because they resolve real filesystem identity via `realpathSync.native()` (which is what resolves Windows 8.3 short names). Wrap with `toForwardSlash()` if you need forward slashes.

- `normalizePath(target, { within })` - resolve `target` (a relative one against cwd), then return its real path — symlinks followed, 8.3 short names expanded — or the resolved path when nothing is there. `within` is the tree being crawled: links beneath it are read hop by hop, and one to a network or device path is refused. Pass `target` itself when it IS the operator's own path.
- `normalizedTmpdir()` - `os.tmpdir()` with short names resolved
- `mkdirSyncReal()` - create a directory and return its real path; `mkdirSyncRealAs(purpose, path, options)` is the same with its `IoPurpose` stated (`null`: none), for a directory outside the root
- `resolveFromImportMeta()` - resolve paths relative to an `import.meta.url`
- `dynamicImportPath()` - `import()` an absolute path (works on Windows, which rejects bare absolute paths)
- `isUnderRoot(root, candidate)` - the containment verdict a delete/copy/uninstall sink asks, answered by the filesystem: `'inside'` (a strict descendant, realpath-judged), `'outside'` (including the root itself and any symlink that leaves it), or `'absent'` (nothing there yet, and creating it would land inside). Both sides are canonicalized from their deepest existing ancestor, so a root reached through a symlink still contains its members; a refused path throws rather than reading as absent
- `direntKind(entry)` (main barrel) - what a `Dirent` itself is: `'file' | 'directory' | 'symlink' | 'other'` — the link question asked first, for walks that must not follow (a delete, a size count)
- `direntKindFollowing(dir, entry)` / `direntKindFollowingSync()` - what a `Dirent` resolves to, one `stat` for a link: `'file' | 'directory' | 'dangling' | 'other'` — for walks over a trusted tree where a link is how the entry got there. Both exist because `isFile()` and `isDirectory()` are BOTH false for a symlink, so a walk that tests only those drops every link silently (`local/dirent-type-needs-symlink-check` refuses that shape)
- `fillPathSpellings(requests, fsCache)` - pass 1 of the case-exact existence check: walk each
  `{ referrer, target }` from the deepest directory the two share, listing every directory on the way
  down exactly once. The only I/O in the pair
- `pathSpellingFrom(table, referrer, target)` - pass 2: pure judgement against the table pass 1
  returned, reporting the path as disk spells it when the asked-for spelling differs only by case or
  by Unicode normalization. Fill **once** over the whole set and then judge each reference — a fill
  per reference reinstates the serialized `readdir` this shape removes.
  ⚠️ It judges **every component**, not just the basename: judging only the last one hands each
  directory component back to the host filesystem's own folding, so a link that resolves on
  macOS/APFS 404s on a case-sensitive filesystem — and a basename-only correction still leaves the
  author with a broken path
- `DirectorySpellingIndex` / `spellingWalkRoot(referrer, target)` - the index the pair walks over, and
  the root it walks from, for a caller that cannot enumerate its targets up front
- `FsLookupCache` - per-run memo for `realpath`/`readdir`, sharing in-flight promises. Construct one per
  validation run and let it die with the run — never a module-level singleton, or a long-lived process
  answers from a stale directory listing. `realpath(p)` answers a `RealpathRow` — `{ path, fault }` — and
  never rejects on a filesystem errno: a path that resolves to nothing, or one the OS declined to resolve,
  is answered from its nearest resolvable ancestor, the second carrying the `RealpathFault`
  (`{ errno, faultClass, error }`) for the judge to report against that one target. `fillRealpaths` /
  `realpathRowFrom(table, p)` read the same rows from a table filled up front (a missing row throws)
- `realpathNativeSync(p)` / `realpathNative(p)` (`./io`) - the native realpath, forward-slashed, asked
  again of the JS realpath when the volume cannot answer a final-path query
  (`isFinalPathUnanswerableError`: Windows' `ERROR_INVALID_FUNCTION` is `EISDIR`; `ENOTSUP`, `EOPNOTSUPP`).
  Every other error is thrown as it was, for the caller to classify
- `symlinkCapability()` - probes once (memoized per process) whether this host can create symlinks (Windows needs Developer Mode or `SeCreateSymbolicLinkPrivilege`), returning a `SymlinkCapability` token or `null`
- `createSymlink()` / `createSymlinkAsync()` - the sanctioned way to create a symlink in test code; both require a `SymlinkCapability` from `symlinkCapability()`, so a test cannot reach the raw syscall without first proving the host supports it (or explicitly skipping via vitest's `skip()`), and a link type (`'file'`, `'dir'` or `'junction'`), which Windows needs and no caller may leave to Node's guess
- `stat()` / `statSync()` / `lstat()` / `lstatSync()` / `readdir()` / `readdirSync()` / `opendirNamesSync()` / `readlink()` / `readlinkSync()` / `realpath()` / `realpathSync()` / `existsSync()` / `readFile()` / `readFileSync()` / `writeFile()` / `writeFileSync()` / `mkdir()` / `mkdirSync()` / `mkdtemp()` / `rm()` / `rmSync()` / `rmdir()` / `unlink()` / `unlinkSync()` / `rename()` / `symlink()` / `symlinkSync()` / `chmod()` - the `node:fs` operations, counted: each call counts its operation (`io.fs.stat`, `io.fs.writes`, ...) and the place its path is in (`io.place.root`, `io.place.vatState`, ...), whether it succeeds or throws, and nothing is refused for its place. A call outside the project root that states no purpose also counts `io.place.unintended`. The `./eslint` rules judge a call to one of these as they judge the `node:fs` call it wraps
- `outside` - the same operations, each taking a required `IoPurpose` first (`outside.readFileSync('gitMetadata', path)`): a call that leaves the root on purpose. A purpose names the places it is expected to reach (`gitMetadata`: the host, the root, and VAT's own temp and cache, where a repository VAT staged is climbed); a call that lands elsewhere outside the root counts `io.place.purposeMismatch`
- `openForReading(path)` / `openForReadingSync(path)` - a `CountedReader` (`CountedReaderSync`): `{ read(buffer, position), size, mode, chunks(), readAll(), close() }`, where `size` and `mode` are the open's `fstat`, every read counts one `io.fs.reads` (so `chunks()` counts one per chunk) and `readAll()` reads from offset 0 until a read answers 0, as `readFile` does: `size` is where its first read stops, never where it ends, so a file that reports size 0 is still read and a directory refuses with `EISDIR`
- `openOnceSync(path)` - opens a file for reading and closes it, reading nothing: it throws what the open throws, so it says whether the file can be opened now. One `io.fs.open`, and it never waits on a named pipe
- `homeDirectory()` / `tempDirectoryName()` / `currentDirectory()` - `os.homedir()`, `os.tmpdir()` and `process.cwd()`, unresolved; they count nothing, and a path built from them is classified when an operation acts on it. `changeDirectory(path)` is `process.chdir`, and counts nothing either
- `resolvePackage(from, specifier)` - Node's own resolution of `specifier` from the file `from`: the absolute path, or Node's error (`MODULE_NOT_FOUND`, `ERR_PACKAGE_PATH_NOT_EXPORTED`). Counts one `io.resolve.calls`
- `readEnv(name)` / `setEnv(name, value)` - read and write a variable of `ENV_NAMES` (type `EnvName`), every variable VAT reads (on Windows a name is found in any casing, as Windows finds it); `readOperatorEnv(name, purpose)` reads one the operator named (`OperatorEnvPurpose`: a link-auth token variable, an npm lifecycle variable in any casing); `envSnapshot()` is a frozen copy for a child's `env`, never for looking a name up (a plain object loses Windows' case-insensitive lookup); `operatorEnvironment()` is the live environment, for looking up names the operator chose that are only known at run time

### Processes — `@vibe-agent-toolkit/utils/process`

- `safeExecSync()` / `safeExecResult()` / `safeExecFromString()` - cross-platform command execution with no shell injection
- `spawnHardened()` - async spawn with streaming stdio and correct Windows `.cmd`/`.bat` launching
- `spawn(command, args, options)` - `child_process.spawn`, counted; its `stdio` array also takes a `ChildOutput`'s `slot`. It does not launch a Windows `.cmd`/`.bat`/`.ps1` wrapper, which is what an npm-installed CLI is there: use `spawnHardened()` for one. `spawnSync` is its synchronous form
- `openChildOutput(purpose, path)` - a new file a child writes its output to and this process copies from, mode 0600; a file or link already at `path` is refused (`EEXIST`): `{ slot, closeWriteEnd(), copyFrom(position, write), closeReadEnd() }`. It shows no file descriptor; every read `copyFrom` makes is counted, and it answers the new offset. Close the write end right after the spawn (the child holds its own copy) and the read end before removing the file's directory
- `startWorker(entry, options)` - `new Worker(entry, options)` for a module's path; `eval` is refused. Counts one `io.process.threads`, at no place
- `writeOutput(output, bytes)` - write to `STANDARD_OUTPUT`, to `STANDARD_ERROR`, or to `REPORT_OUTPUT` (the pipe a parent gives a child for its report alone: `stdio[REPORT_OUTPUT]`), and return once the OS has taken every byte, so an exit right after it loses nothing. It waits for a slow reader. On a pipe that does not block it throws when the reader takes nothing for about ten seconds; after `makeStdioBlocking()` it waits as long as the reader does. Counts one `io.process.outputs`, at no place; what goes through `process.stdout` is not counted
- `whenStandardInputEnds(end)` - call `end` once, when standard input ends, closes or cannot be read. What arrives on it is discarded. A terminal, a pipe or a socket does not keep the process alive for it; a file does until it is read to its end, which `/dev/zero` never reaches
- `shouldUseShell()` / `windowsShellQuote()` / `buildWindowsShellLine()` - Windows shell-invocation helpers
- `isToolAvailable()` / `getToolVersion()` / `hasShellSyntax()`
- `makeStdioBlocking()` - stop `process.exit()` truncating output in a published bin
- `TERMINATING_SIGNALS` / `isTerminatingSignal()` / `reRaiseSignal()` / `handleTerminatingSignals()` / `REPEAT_SIGNAL_WINDOW_MS` - the signals a process must clean up before dying of, the ONE way to handle them (runs every live guard's cleanup on the first signal, swallows a repeat within `REPEAT_SIGNAL_WINDOW_MS`, ends at once on a later one, otherwise dies of it once the cleanups settle; `local/no-raw-signal-listener` bans raw listeners), and dying of one (status 128+n on POSIX; a fallback exit code on Windows or under PID 1)
- `observeContinueSignal()` - observe a SIGCONT (the end of a stop) without changing what it does; the one installation of a SIGCONT listener (POSIX only). SIGTSTP is never intercepted
- `killProcessTree()` - SIGKILL a child and everything it started: its process group on POSIX when it leads one, `taskkill /T /F` on Windows, an already-gone target absorbed

### Git — `@vibe-agent-toolkit/utils/git`

- `gitFindRoot()` - find the repository root from a starting directory
- `gitLsFiles()` - enumerate tracked files
- `gitChangedFiles()` - the files under a root that this change touched: one `git diff-tree` from the merge base of a base ref and HEAD to the working-tree snapshot (`gitTreeSnapshot`, untracked non-ignored files included), each with its change kind and rename source; paths read as bytes, a non-UTF-8 path refused; more than one merge base, a shallow clone cut short of the merge base, a skip-worktree file deleted from disk outside a sparse checkout, a skip-worktree file on disk inside a directory a sparse index holds collapsed (the one flag rule, `judgeIndexFlags`, which `gitTreeKey` shares: assume-unchanged, and skip-worktree on a file present on disk, hide nothing, because the snapshot clears both), a root whose filesystem folds case (probed by file identity) while `core.ignorecase` is not true, or on such a filesystem a changed path (or a rename's old side, wherever its new side lands) spelling the root in another case or Unicode normalisation, refused — every refusal returned as a value with its kind, never thrown
- `gitNoAnswerFor(root)` / `gitNoAnswerError(root, consequence)` - the one classifier for git's silence about a root: `GIT_NOT_FOUND_CODE` for a git missing from PATH, `GIT_NO_ANSWER_CODE` for not a repository or unreadable; its two sentences are banned as literals anywhere else in product source
- `gitSnapshotFailureOf(failure)` / `gitSnapshotError(failure, consequence)` - the same classifier for a failed `gitTreeSnapshot` (which returns `{ ok: false, kind: 'not-taken', cwd, repositoryRoot, attempt }`, `attempt` being one real `git add --all` into a throwaway index run to ask git why): one code per cause in every lane — `GIT_NOT_FOUND_CODE`, `GIT_FAILED_CODE` (out of time or output, or a cause git does not state), `GIT_NO_ANSWER_CODE` (not a repository), `GIT_SNAPSHOT_UNREADABLE_CODE` (a file the OS will not let git read, named), `GIT_SNAPSHOT_REFUSED_CODE` (git's `fatal:`/`error:` quoted); the crawl throws it and `gitChangedFiles` reports it as a fault kind. A key `gitTreeKey` declined (`GitTreeKeyFailure`) is classified too: `GIT_SNAPSHOT_INDEX_HIDES_CODE` for `index-hides` (a sparse index's collapsed directory: the first skip-worktree files on disk named, with `git config --unset sparse.expectFilesOutsideOfPatterns` as the remedy), for `case-collision` (the two paths named) and for `lfs-undecidable` (the first Git LFS files named that are absent or no regular file on disk, with `git update-index --refresh` / `git lfs pull` as the remedy), `GIT_SNAPSHOT_UNREADABLE_CODE` for `lfs-file-unread` (an LFS file the OS would not let VAT `lstat` or read, with its errno), or `GIT_FAILED_CODE` / a git-run code for a git command the key asks that gave no usable answer (`flags-unlisted`/`flags-unreadable` for the flag listing, `lfs-unlisted`/`lfs-unreadable` for the LFS pass's `check-attr`, `cat-file` or `config`)
- `gitTreeKey()` / `freshGitTreeKey()` - the key for a working tree (the projection store's): `gitTreeSnapshot`'s hash. The snapshot clears assume-unchanged on every entry and skip-worktree on every entry present on disk, in its own copy of the index, so such files key to the bytes on disk. The key is declined (`index-hides`) only when a skip-worktree file is on disk and the index is a sparse index holding a directory collapsed (one `git ls-files --sparse -s -z`, asked only when such a file exists), since an edit inside that directory keeps its staged bytes in the snapshot; and (`case-collision`) when two snapshot paths fold alike and both `lstat` to one `dev` and `ino` (the volume stores them as one file). A skip-worktree entry with nothing on disk (a sparse checkout's file) hides nothing: the tree keys under the hash plus a digest of those absent paths, so the same tree with the files back never shares its key, and the key carries them as `absent`. Git LFS: the snapshot holds a pointer blob for a `filter=lfs` file, so the key reads which regular-file entries are pointers (one `git check-attr --stdin -z filter`; then, only when a path is `filter=lfs`, one `git cat-file --batch-check` and one `--batch` over the blobs under 1,024 bytes, parsed by git-lfs's own pointer grammar, `ext-` extension lines and the older version URLs included) and whether each is pulled (one `lstat`, and a read of a file under 2,048 bytes: not pulled when it parses as a pointer naming the same oid, pulled otherwise), and appends `+lfs:<digest of each pointer's path and pulled bit>` when there are pointers. The key is `GitTreeKey` (`GitTreeSnapshot & { lfs: LfsReading }`): `lfs.pointers` (`LfsPointer`: `absolutePath`, `lfsOid` (the sha256 the pointer names), `pulled`, `extended` (it has `ext-` lines)) and `lfs.filter` (`configured` or `not-configured` by whether a `filter.lfs.*` key is set, `not-asked` when there is no pointer). One `git ls-files -v` per snapshot and one `lstat` per skip-worktree entry; no file is hashed, and none is read but an LFS pointer's file under 2,048 bytes
- `gitSnapshotAbsentEntries()` - the snapshot entries absent from disk under a skip-worktree flag, as absolute forward-slashed paths (or the `GitTreeKeyFailure` when the flags could not be listed): the snapshot still lists them, so the git crawl lane drops them; read from the key's own listing, no second spawn inside a `withGitSnapshotCache` bracket
- `openGitObjectReaders({ signal?, gitVersion? })` - the run's object readers (`GitObjectReaders`): one long-lived `git cat-file --batch-command` per repository root from git 2.36 (before it, a `--batch-check` child for sizes and a `--batch` child for bytes), at most four children live, each started on its first ask; `read(root, oid)` returns a blob's bytes exactly as git stores them (never `--filters`), `size(root, oid)` returns a blob's size, `close()` kills each child and waits for it to exit. Requests are object names only. Lazy fetch is refused (`GIT_NO_LAZY_FETCH=1`, and `--no-lazy-fetch` from git 2.45). A missing object rejects that read with `GitObjectMissingError`; a child that exits rejects what it still owed with `GitObjectReadError`. Each object read counts `content.gitRead`, and each size `content.gitSized`
- `gitMembersOf(key, objects)` - a tree key's members (`GitMembers`): its regular files (`100644`, `100755`) other than absent skip-worktree entries and Git LFS pointer paths, each with its object name and key kind (`git-sha1` for 40 hex, `git-sha256` for 64), looked up by the absolute spelling the snapshot gives it (`memberAt`); `sizeOf` and `bytesOf` read through the given readers. `null` for a partial clone on a git before 2.45, whose files then key from disk
- `parseBatchHeader()` / `frameBatchRecord()` / `batchCheckOf()` - the one reader of `git cat-file --batch` and `--batch-check` output, framing each body by its byte count
- `isGitIgnored()` - check whether a path is gitignored (outside a repository it answers from the filesystem, spawning nothing)
- `loadGitignoreRules()` - load a repository's ignore rules
- `GitTracker` - cached tracked-file lookups for repeated checks
- `parseGitUrl()` / `isGitUrl()` - recognize and decompose git URLs, including `owner/repo` shorthand and `#ref:subpath` fragments
- `nonInteractiveGitOverrides()` - env and `git -c` overrides that stop a clone blocking on a credential prompt

**One root finder, on purpose.** `gitFindRoot()` is the only one in the package. There used to be a second name, `findGitRoot()`, whose entire body was `return gitFindRoot(startDir)`; two names for one function guarantees half of all callers pick each. Keeping it off this entry was not enough — it stayed on the `.` barrel, so both names were still one import away — so it has been removed outright. Replace any `findGitRoot(` with `gitFindRoot(`; the behavior is identical.

### Archives — `@vibe-agent-toolkit/utils/archive`

The ONE module that reads or writes a ZIP or a tarball. `adm-zip` and `tar` are loaded here and nowhere else — by bare name or any subpath, with `import`, `import()`, `require` or `createRequire` (`no-restricted-imports` and `no-restricted-syntax`, with no test-helper exemption), so every lane that opens an archive gets the same answer.

- `extractArchive(source, into, { format, limits, omit? })` - (`omit` leaves an entry unwritten — a host's litter beside a skill — while it is still judged) extract a `{ file, side }` or `{ bytes, label }` archive into the directory `into`. The whole entry list is judged BEFORE anything is written, so a refused archive leaves nothing behind; files are written exclusively, never through a link, with mode `0644` or `0755` by the executable bit only. `limits` is required: an omitted bound is the failure
- `openArchive(source, options)` / `listArchive(source, options)` - the entries without extracting, for a lane that inspects (`read(entry)` inflates one, bounded by its declared size)
- `archiveEntryRefusal(entries)` - the entry policy alone, pure: a symbolic link, a hard link, a device, a FIFO or an entry of a type the tar reader does not model (sparse, continuation, an unknown type byte — listed as `other`, never dropped); an absolute, drive-rooted, UNC, `..` or NUL-bearing name; a segment Windows cannot write as named (a `:`, one of `<` `>` `"` `|` `?` `*` or a control character, a trailing dot or space, a device name such as `CON` or `com1.txt`), on every host; a segment some filesystem resolves to `.git` (any case or Unicode spelling, `GIT~1`), at any depth; one name listed twice; a file with an entry beneath it; two names that are one where a volume folds them (`foldedSegment`)
- `ArchiveRefusedError` / `ARCHIVE_REFUSED_CODE` - the refusal, with its `reason` (`unreadable` — bytes that are no archive of the format, the one reason a lane may pass bytes on; `unsupported` — an archive that parsed and VAT will not take: a ZIP64 ZIP, a directory two readers would read differently, or a tar entry (named) cut short — never passed on by any lane; `link`, `hardlink`, `special`, `unsafe-name`, `name-clash`, `too-many-entries`, `too-large`) and the first offending `entry`; the CLI maps the code to `INPUT_UNREADABLE`. A filesystem fault is an `FsFaultError` instead — the read on the source's side, every write `environment`
- `ArchiveEntryReadError` / `ARCHIVE_ENTRY_UNREADABLE_CODE` (the code is on the main barrel too) - one ZIP member, of an archive whose entry list passed, that does not inflate or holds other than its directory declares: met when the member is READ — `read(entry)`, an extraction writing it, `zipOfArchive` copying it — never at open. `reason` is `unsupported` and `entry` always names the member. Its own code, `ARCHIVE_ENTRY_UNREADABLE`, so the predicate (`isArchiveEntryReadRefusal`, on the main barrel only) reads the `VatError` brand and that code — never the reason, the entry or the prototype — and a lane that may go on (the org verb's check of a skill's files) skips that one member and reports it, telling it from every refusal of the whole archive. The CLI maps the code to `INPUT_UNREADABLE`
- `ARCHIVE_LIMITS` (50,000 entries, 256 MiB expanded) / `ARCHIVE_DOWNLOAD_MAX_BYTES` (100 MiB) - the bounds every VAT lane passes. A tarball is inflated through ONE gzip layer, capped; a stream still compressed after it (gzip again, zstd) is refused by what it is, never handed on to fail as a malformed tar header. A ZIP's entry count and a name it lists twice (`name-clash`, as in a tarball) are read off its central directory before the ZIP library builds a record; there are two locks on which directory is the archive's. VAT's own: the end record must be the END of the archive (it and exactly the comment it declares), no end-record or ZIP64 signature may stand beside or after it, its two counts must agree, the directory must run exactly from its start to the end record, no byte may stand before the first local header it lists (a self-extracting stub, adjusted or not), each record's offset must hold that entry's own local header (so a directory record cannot stand over an unlisted entry), and no record may hold `0xFFFFFFFF` for a size or its offset (ZIP64) — else `unsupported`. (A member that does not inflate is refused when it is read: `ArchiveEntryReadError`.) And the library's: the entries it builds must be, name for name, the ones VAT read (`sameDirectory`)
- `archiveEntryPlace(name)` (main barrel) - an entry name as the segments it lands at: a backslash read as a separator on every host, empty and `.` segments dropped. Pure, and loads no archive library: for a rule over entry NAMES (the skill-ZIP layout)
- `zipOfDirectory(dir)` - the bytes of a ZIP of a directory, for the lanes that package one; every entry made on Unix whatever host writes it, a directory `0755` and a file `0644` or `0755` by the host's execute bit (Windows has none, so every file it writes is `0644`) — never the mode `stat` reports (on Windows a directory `0666`, which a Unix reader could not enter)
- `zipOfArchive(source, { format, limits, omit? })` - the ZIP VAT writes of an archive it accepts: judged whole as `extractArchive` judges it, then only the entries it lists (minus `omit`), each named by the place it lands at, mode `0644`/`0755`, every entry made on Unix whatever host writes it (so a host-aware reader reads the mode) — what a lane that passes an archive ON sends, so the bytes that leave are exactly what was judged
- `readArchiveFile(file, side, limits)` - an archive file's bytes, read once (non-blocking open, sized before reading, a fault classified on `side`), for a lane that both judges and sends them as `{ bytes, label }`

### Network — `@vibe-agent-toolkit/utils/net`

The ONE way to make an HTTP request. `fetch(purpose, url, request)` sends a `HEAD`, `GET`, `POST` or `DELETE`, follows the redirects of a read, honours the operator's proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`) and answers `{ status, headers, forwarded, body }` for any status. `forwarded` says a proxy (one a PAC file names included) answered any request of the call in the target's place, as one does for plain `http:`, so a refusal may be the proxy's own. Every bound is stated by the caller; there are no defaults.

```ts
import { fetch, NetError } from '@vibe-agent-toolkit/utils/net';

const { status } = await fetch('webCheck', 'https://example.com/', {
  method: 'HEAD',
  userAgent: 'my-tool',
  maxRedirects: 8,
  connectTimeoutMs: 5000,
  responseTimeoutMs: 10_000,
  body: 'discard',
});
```

What the request's fields mean:

- The purpose is `webCheck` (is a link alive), `webContent` (a page or a file), `serviceApi` (a service's API), `embeddings` (text sent for its embeddings) or `modelDownload`. Every other `IoPurpose` is for files: the request is still made, and `io.place.purposeMismatch` counts it
- The URL alone says where a request goes: a path that looks like a host (`//other.test/x`) is a path, through any proxy, and a `Host`, `Expect` or `Trailer` among `headers` is refused
- Every value in `headers` is treated as a secret, and sent to the URL's own scheme, host and port only. A redirect anywhere else drops them all for good, along with a login in the URL. The exception is a proxy: for a plain `http:` URL it reads them all, so list the host in `NO_PROXY` to send them directly, or for a `POST` or `DELETE` state `route: 'direct'`
- A login in the URL is sent as Basic, only after its own origin answers 401 asking for it. A login in a `Location` is never used
- With `body: 'discard'` the connection closes once the headers are in; `{ maxBytes, idleMs, totalMs }` reads the body under those bounds; `totalMs: null` states that the whole may take any time, as long as it keeps coming. A body that is read is asked for unencoded, and nothing decodes one: an encoded body fails with `NET_ENCODED`, or, on a status outside 2xx, is left unread (`body` is `null`) so the status is kept
- With `retry429: { times, withoutHeaderMs? }` a 429 is asked again after its `Retry-After` (seconds or a date), up to a minute; a server that asks for longer has given its answer

A `POST` or `DELETE` carries `content` (its bytes, or `null` for none) and a `route`, takes no `maxRedirects` or `retry429`, and differs from a read:

- Its `route` is `'environment'`, through the proxy the environment names, or `'direct'`, to the server itself whatever it names: that is how a secret goes over plain `http:`
- It is sent once. A redirect, a 401 or a 429 is the answer, and nothing repeats it after a lost connection
- A long upload that keeps moving is not cut off: `responseTimeoutMs` runs from the last piece of `content` the connection took
- Its length is that of `content`: a `Content-Length` or `Transfer-Encoding` among `headers` is refused
- A status outside 2xx that arrives before all of `content` was sent ends the sending, and is the answer. So is a 2xx that arrives early, once its body is complete: what was not sent by then never is, and `contentSent` is not told
- A login in the URL is not sent

What comes back:

- `NetError` - every failure, by `code`: `NET_ABORTED`, `NET_BAD_URL`, `NET_ENCODED`, `NET_FAILED`, `NET_PROXY`, `NET_REDIRECT`, `NET_TIMEOUT`, `NET_TLS`, `NET_TOO_LARGE`. `NET_PROXY` says nothing about the target, a refused tunnel included. The message names a system code, a host and a port, and never a URL, a header, a login or another library's error, which is not attached either. `contentSent` is `null` when nothing of the last request was sent, so the server cannot have acted on it, and otherwise the bytes of `content` handed over; `status` is the status that had arrived, or `null`. Both are required where one is made: `NO_REQUEST_MADE` is for a failure no request came before
- `retryAfterMs(value, nowMs)` - what a `Retry-After` asks to wait in ms, at least 250, or `null` when it says nothing usable
- Counted per request in `io.net.requests`, by `io.net.requests.loopback` / `io.net.requests.remote` and `io.net.redirects`, with `io.net.bytes` for bodies read

### Test helpers — `@vibe-agent-toolkit/utils/testing`

- `tarFixture(entries, { gzip? })` / `zipFixture(entries, { compress? })` / `archiveEntriesOfDirectory(dir, prefix?)` - an archive written byte by byte with no library, so a test can make the entries no library will write: a link, a hard link, a FIFO, `../x`, a name listed twice, a declared size that lies. `hostileArchiveRows(limits)` is the shared table of archives every extracting lane must refuse, each with the `reason` expected

- `setupAsyncTempDirSuite()` / `setupSyncTempDirSuite()` - per-suite temp directories with cleanup
- `createTempDir()` / `createTempDirAsync()` / `removeTempDir()` / `tempDirTracker()` - the per-call temp-directory primitives; `removeTempDir` refuses, by name, anything not inside the host tmpdir as the filesystem sees it; `underTemp(path, root)` asserts `path` is inside the temp dir `root` (itself inside the host tmpdir) and returns it canonical (resolved, no `..` segment left), which is how a test declares a `dist` path built from something `checkBuiltOutputEdges` cannot trace to be temp
- `scratchTmpdirEnv(prefix)` - `{ enter, leave, current }`: make a fresh scratch THE temp directory (`TMPDIR` / `TEMP` / `TMP`) for one test and restore it after — the DESTRUCTIVE-CODE guard for any test that reaches a disposal path, spawned children included. Framework-free: register `enter` / `leave` with the runner's hooks; `registerScratchTmpdir(prefix, { beforeEach, afterEach })` does the registering
- `CANNOT_DENY_READS` / `PERMISSIONS_ENFORCED` - whether a `chmod 000` denies anything on this host (Windows and uid 0 read everything); route through `skip()` so the skip is visible
- `tmpdirFoldsCase()` - whether the OS temp dir's filesystem folds letter case (probed once, not inferred from the platform); gate a case-alias fixture on it
- `NODE_EXECUTABLE` / `gitExecutable()` / `resolveExecutable(name)` / `findExecutable(name)` (`undefined` instead of a throw, for a test that skips without the tool) / `executableCandidates(name, platform, pathext)` - absolute paths for the binaries a fixture spawns: the running node, and `git` found by walking `PATH` once for the first regular executable file (`PATHEXT` names on Windows) and cached. A fixture spawns these instead of a bare `'git'` or `'node'`, so no writable directory on `PATH` decides what runs.
- `selfSignedCert(host?)` - a key and certificate for a `node:https` server on 127.0.0.1, and for the name `host` when one is given, made in memory and trusted by nobody, so no private key is committed
- `impersonateHost(name, answer)` - a local server a client takes for `name` on port 443, behind a proxy that opens a tunnel to nothing else, so no request leaves the machine: set `HTTPS_PROXY` to its `proxy` and trust its `cert`. It keeps every request it `received`, and all the proxy was `asked`
- `buildHostileTree(base)` / `hostileTreePerTest(prefix)` / `HOSTILE_NAMES` - the one hostile fixture every sink is tested against: a root with a member, a `..`-named member, a symlink pointing out, one pointing in, a dangling one, an alias link to the root, an unreadable directory, a 200-character name, plus a sibling `victim/secret.txt` outside the root; and the table of names (`../victim`, `..`, `.`, `''`, `/victim`, `C:\victim`, a NUL byte, …) a sink must refuse. Fields the host cannot build are `null`
- `installFaultFs({ within, faults, rewrites })` / `injectedErrnoError()` - an in-process fs fault injector: patches `node:fs`, `fs.promises` and `FileHandle.prototype` (then `syncBuiltinESMExports`) so a named import, node-tar, adm-zip and write streams are all reached; fails the nth matching call under `within` with a chosen errno (`ENOSPC`, `EACCES`, ...) and can rewrite `stat` results (`ino: 0`, case aliasing). Install BEFORE opening a handle; `cpSync` and native recursive `rmSync` can be failed as a call but not per file inside. `await session.settled()` before `restore()`: a caller's promise can settle while fs work it started goes on (Node's `rm` rejects on its first failed child and leaves the siblings running), and that work would otherwise run under the next session
- `INJECTED_ERRNOS` - every errno the injector can raise; each has a class in the fs-fault table (a unit test pins it).
- `faultRuleOf(spec)` / `faultFsSpecOf(json)` and `dist/testing/fault-fs-preload.js` - the injector for a SPAWNED process: `node --import <utils>/dist/testing/fault-fs-preload.js <bin> ...` reads `VAT_FAULT_FS` (`{"within", "faults": [{"family", "op", "pathIncludes", "nth", "errno"}]}`) and installs those faults before the program loads; a spec matches a path by substring, since a predicate cannot cross a process boundary. The preload is never re-exported from `./testing` (importing it IS the installation)
- `snapshotTree(root, { rewrites, keyPrefix })` / `diffSnapshots(a, b)` / `subtree(s, prefix)` - a comparable picture of a directory tree (kind, mode, sha256, link target) and a diff that names every difference; never follows a link, never opens a special file, fails loudly on an unreadable directory. `rewrites` normalise text (a per-case root, a timestamp) or, with `rewriteBytes`, a binary file (an archive's entry times) before hashing so two runs in different roots compare equal
- `normalizeCommandOutput(text, { corpusRoot, vatRoot, homeDir })` / `buildPathSubstitutions(context)` - the ONE normalizer for captured whole-command output, shared by the lab's verdict facet and the CLI system tests: it rewrites only measured instabilities (durations, the absolute roots a stream names) so two runs over an unchanged tree normalize to identical text. Pure; every rewrite needs a measurement behind it
- `overOutputRowsMarkdown(target)` - a markdown document over the default parse `outputRows` limit and far under every other one, the heap included, whatever `--max-old-space-size` the process runs under (its rows are a frontmatter sequence, not body links, which peak at 300 to 400 MiB of live heap); nonce-led, so no earlier parse of the same bytes is served from the shared cache
- `getTestOutputDir()` / `getTestOutputBase()` - isolated test output paths
- `atLeastTierTimeout(tierTimeout, budgetMs)` - the timeout a test that needs `budgetMs` passes: `max(tier default, budget)`, so the platform-scaled default is the floor and the measured budget the ceiling — never a literal that shrinks the default on a slow platform, never a multiple that scales an hour-sized budget by the Windows factor. Throws on a non-finite or non-positive input (a config that provided no tier value)
- `detachGitEnv()` / `INHERITED_GIT_ENV` / `errnoError(code, syscall, target)` - clear the git variables a hook exports from this process and get back the restore function; the list it clears; and a `NodeJS.ErrnoException` a fault double throws. Only here: the `.` barrel does not carry them

### Project roots — `@vibe-agent-toolkit/utils/io`

- `findProjectRoot()` - the VAT project root: nearest `vibe-agent-toolkit.config.yaml`, else nearest `.git/`, else `null`
- `findConfigFile()` / `findNodeWorkspaceRoot()` - the narrower individual probes
- `resetProjectRootCaches()` - invalidate the module-level walk-up cache (long-lived processes and tests that mutate fixtures)

These are CLI-boundary functions: inner libraries should take a root as a parameter rather than discovering one. They return `string | null` with no internal fallback, so a caller with no root has to decide one rather than silently landing on an absolute path.

**These four are VAT-shaped — read this before reaching for them.** `findProjectRoot()` looks for `vibe-agent-toolkit.config.yaml` and then `.git/`; if your repo's notion of "root" is a `pnpm-workspace.yaml`, a `turbo.json`, or a lockfile, that ladder is not your ladder — and for a *published* package, keying anything on `.git/` is a bug, since it will not be there at install time. `findNodeWorkspaceRoot()` is narrower still: it needs a `package.json` carrying a `"workspaces"` key, or a `pnpm-workspace.yaml` that lists `packages`. `findConfigFile()` hardcodes VAT's config filename. If you want a git root, take `gitFindRoot()` from [`./git`](#git--vibe-agent-toolkitutilsgit); if you want your own marker, a six-line walk-up is more honest than a helper whose ladder you have to work around.

They are on the [`./io`](#import-narrowly) entry, which reaches no third-party package. What decides whether a name belongs on an *entry* is how heavy the only other door is: on the barrel, these four once cost five third-party packages to reach while their own code imports nothing but `node:fs` and `node:path`. Publishing them is not a claim that the ladder fits you — only that finding out shouldn't cost a dependency graph.

### Ordered and bounded async iteration — `@vibe-agent-toolkit/utils` (barrel only)

- `forEachInOrder(items, fn)` / `mapInOrder(items, fn)` - run `fn` one item at a time, each call starting after the previous settles; the first rejection stops the run and later items never start. For when order is the contract: ordered writes, first-refusal-wins errors, a shared memo or sink, a report whose order is its meaning.
- `everyInOrder(items, fn)` - `Array#every`, in order and awaited: stops at the first `false`. The idiom for a loop that used to `break`.
- `mapWithConcurrency(items, fn, limit = FS_CONCURRENCY)` - `Promise.all`-shaped with at most `limit` calls in flight, results in input order. For independent work over a population-sized list, where a bare `Promise.all` would open a descriptor per item.
- `mapConcurrentFailingInOrder(items, fn)` - `mapWithConcurrency`, but every call settles and the rejection of the EARLIEST item by position is rethrown — the error a sequential loop would have raised, for independent read-only work.
- `promised(work)` - `work()` as a promise: its value resolves, a synchronous throw rejects. `Promise.try` for a Promise-shaped API over a synchronous body, until the Node floor has it.

These replace `await` inside a loop, which the repo's ESLint config refuses (`no-await-in-loop`, mirroring Sonar S9382). None is written with `async` or a loop.

### Work counters — `@vibe-agent-toolkit/utils` (barrel only; the env names on `./io`, a worker's io on `./worker-io`)

- `countWork(counter, n)` - add `n` to one counter of the closed set `WORK_COUNTER_NAMES` (type `WorkCounter`); `n` is required, and a negative or non-integer `n`, or a name outside the set, throws `RangeError`. Always on. `git.calls` throws here too: a git process is counted only at the two spawn sites in this package (`runGit` and the tree snapshot), which also log it. So does every `io.*` counter (`IO_COUNTER_NAMES`, type `IoCounter`): only the io primitives count them
- `ioIsTimed()` / `deferWorkerIo(timed)` / `takeWorkerIo()` / `giveBackWorkerIo(io)` / `settleWorkerIo(io)` - a thread whose io its parent counts (the parse worker) is told at its start whether the parent times io, defers at startup, hands each reply the `WorkerIo` it takes (its counts, and its times or `null`), puts back what a reply that could not be posted had taken, and the parent settles it: the counts into its own counters, the times under workers, never its own; an io without both, or with either one malformed, throws before any of it is added, and a take on a thread that never deferred throws. On `./worker-io` only, for the parse pool and its worker; the type of `time` shows no number, because an elapsed value is for the exit dump alone
- `readWorkCounters()` - this thread's counts, every counter present, zeros included
- `forbidWorkCounting(policy)` - declare a thread whose work its parent counts (the parse worker); a later count is reported once per thread on stderr and dropped (`'report'`), or thrown (`'throw'`)
- `forbiddenWorkCountPolicy()` - the policy (`ForbiddenWorkCountPolicy`) to hand a thread this one starts: `'throw'` once a test turned the throw on here, else `'report'`
- `installExitDumps(role)` - at a process entry point (one of `WORK_COUNTER_ROLES`: `'wrapper'` or `'cli'`), register the exit write of one `{ pid, role, counters }` dump (`WorkCounterDump`) into the directory `WORK_COUNTERS_ENV` (`VAT_WORK_COUNTERS`) names (its `ioIntent`, type `IoIntent`, lists per io entry point the unintended and purpose-mismatch calls, with their first 20 paths), and of one `{ pid, role, spawns }` git spawn log (`GitSpawnDump`: each git process in order, with `via`, `args`, `cwd` and the `withWorkPhase` phase it ran in) into the directory `GIT_SPAWNS_ENV` (`VAT_GIT_SPAWNS`) names, and of one io timing dump into the directory `IO_TIMING_ENV` (`VAT_IO_TIMING`) names, which alone turns io timing on: per operation and place, the calls and their time, blocking and waited for apart, read by `vat-lab perf breakdown`; a no-op while all three are unset, and a directory it cannot make is reported once and nothing is written there
- On `./testing`: `__resetWorkCountersForTest()` (zero every counter, lift a forbid and the test throw, take back an installed dump's exit write), `__readWorkCounterDumpForTest(role)` (the body the exit write would file) and `__throwOnForbiddenWorkCountForTest()` (make threads this one starts throw on a count)

### Errors — `@vibe-agent-toolkit/utils` (barrel; `fsBoundary`, `requireConfirmedAbsent`, `pathPresent` and the directory caches on `./io`)

- `VatError` - the base of every error VAT throws on purpose: `new VatError(code, message, { cause })`. `code` is a stable `SCREAMING_SNAKE` identity a catch block dispatches on; `name` is taken from the subclass.
- `isVatError(error, code?)` - the dispatch predicate. Reads a `Symbol.for('vat.error')` brand plus `code`, never the prototype chain, so a `dist` copy of a class still matches a `src` instance. A foreign error carrying a `code` (every `node:fs` errno) answers `false`.
- `fsFaultOf(error)` / `classifyFsFault(error, { side, action, origin?, shapeFromSource? })` / `withFsFault` / `withFsFaultSync` / `fsBoundary(roots)` - the one errno classifier. `fsFaultOf` walks `cause` (bounded) and answers `{ errno, faultClass, path, dest, syscall }` for a filesystem errno — one the table does not list, on an error a system call raised, is `device`, never `undefined` — `path` and `dest` without the `\\?\` namespace prefix Node may report them with, read once there for every consumer — `undefined` for anything else. `classifyFsFault` returns an `FsFaultError` (code `FS_FAULT`, with `side`, `faultClass`, `errno`, `path`, `origin`, `action`) and passes a non-fs error or an existing `VatError` through untouched. Classes: `absent`, `refused`, `exhausted`, `wrong-type`, `occupied`, `busy`, `unsupported` (EROFS included), `device`. `fsBoundary({ source, destination, environment })` decides the side from the path the OS named, not from the wrapper; `shapeFromSource` attributes a layout fault (`isLayoutFault`: the `wrong-type` and `occupied` classes, and `ENOTDIR` — a file in the way) of a write whose layout an input decided to `source`; every other fault keeps its side. The side x class -> refusal table lives in `schema`, not here. `isFsFaultError(error)` dispatches by brand. A site that resolves a link (or a path through links) and has an answer for one that resolves to nothing asks the one predicate `isUnresolvableLinkError` through one of two catch bodies, chosen by its lane. A WRITE lane (a copy, an install) calls `assertUnresolvableLink(error, ctx)`: it returns when the link resolves to nothing, and otherwise throws the error classified on `ctx` (a non-fs error as it was). A READ/REPORT lane calls `linkResolutionFault(error)`: `undefined` when the link resolves to nothing, the `FsFaultFacts` of any other filesystem errno — a fault for that one target, reported against it while the run goes on — and a non-fs error or a `VatError` rethrown. `FsLookupCache.realpath`, `canonicalizeSync`, link validation and the resources projection's extent, realizations and identity are read lanes. The link validator's existence walk (`DirectorySpellingIndex`) reads a directory listing that failed with an errno the predicate calls unresolvable (`ELOOP`) as absence, so one link gets one answer from the walk and the realpath beside it; `listingFailure` itself keeps `absent` to `ENOENT`/`ENOTDIR`, the crawler's enumeration question.
- `requireConfirmedAbsent(entry, absentError, ctx, { follows, sideOf })` - believe a probe's "nothing there" (`ENOENT` / `ENOTDIR`) only when the parent's listing agrees: an entry it lists (a link excepted only for a probe that `follows` links, which sees through to a missing target; never for an `lstat`) means the probe's answer was a fault, thrown classified on `sideOf(entry)`; a parent that cannot be listed throws too, on `sideOf(parent)` (`ctx` carries the action and no side). A registry read or a destination probe must never read a refused entry as empty or free.
- `SideOfPath` / `everywhere(side)` / `sideWithin(root, side, outside)` / `refusedPathOf(error, fallback)` - a fault is charged to the side of the path the OS REFUSED, never to the side of the question the read answered: one probe touches more than its own path (a link walk `lstat`s each component, a confirmed absence lists the parent), so presence probes take a `SideOfPath`. `everywhere` is one side for every path (VAT's staging, one input tree); `sideWithin` puts `root` and what lies beneath it on `side` and every other path on `outside` (the project config, an input, inside the project a build writes into); `refusedPathOf` names the path a refusal acted on, for a caller that classifies a walk's refusal itself.
- `FsFaultError.path` / `.movedFrom` - a fault is named, and `fsBoundary` sides it, by the path the failing SYSCALL acted on, not by Node's `error.path`: for a refused `symlink` or `link` that is the entry being created (`error.dest` — `error.path` is the target text), and for a refused `rename` it is where the entry could not land, with the entry being moved in `movedFrom` and both in the message
- `foldedSegment(segment)` - one path segment as the strictest volume VAT writes onto compares it (the code points HFS+ ignores dropped, stream suffix and trailing dots and spaces cut, NFKD, upper- then lower-cased): two names with one fold are one entry somewhere. The archive entry policy and the plugin build's `files:` destinations are judged by it
- `entryPresentAs(purpose, path, sideOf)` (`./io`) - `pathPresent` in its `'entry'` / `'probe'` form with its `IoPurpose` stated, for VAT's own file outside the root
- `entryPresentIn(directory, name, purpose)` (`./io`) - whether `name` leads to something in `directory`, its links followed and read under the `IoPurpose` stated (`null` for an ordinary call); a chain through a network path is refused, never absent
- `pathPresent(path, mode, sideOf, absence)` - the one presence predicate: `false` only for an absence (the classifier's `absent` class); every other errno is thrown as an `FsFaultError` on `sideOf(<the path the OS refused>)` — the probe, a walked component, or the parent a confirmation lists (origin `content`). Both choices are the caller's and neither has a default. `mode`: `'entry'` (`lstat`: a dangling link is there — ask before writing) or `'follow'` (`stat`: a dangling link is absent — ask before reading). `absence`: `'confirmed'` (believed only once the parent's listing agrees, via `requireConfirmedAbsent`; a contradicted one is thrown — for a place about to be written, the run's own output, or a part of a package whose absence means "go on without it") or `'probe'` (the probe's word — for a caller that refuses or skips an absent path in its own words). Replaces `existsSync`, which answers `false` for an `EACCES` parent too (`local/no-existssync`).
- `isCapacityFault({ faultClass })` - whether a fault is the machine or the filesystem giving out (`exhausted`, `busy`, `unsupported`, `device`): never the input's content or layout, and the one to report first among several failures of one operation (an archive extraction whose entries fail after the disk filled). `fsBoundary(...).classify(error, action, fallback)` classifies an error already caught, for a catch that must first decide whether it is a filesystem fault at all.
- `isLayoutFault({ faultClass, errno })` / `isFileInTheWayError(error)` - whether a write's fault is one an input's layout decided (the only kind `shapeFromSource` moves to `source`), for a consumer judging a promoted fault, such as the CLI fault matrix's I8; `ENOTDIR` alone, a file in the way.
- `FS_SIDES` / `SOURCE_ORIGINS` - every `FsSide` (`source`, `destination`, `environment`) and every `SourceOrigin` (`argument`, `config`, `content`), as `const` tuples the two types derive from: for a consumer that keys a table by them, such as the schema refusal table's drift test.
- `FS_FAULT_ERRNOS_BY_CLASS` - the classifier's own table, class to errnos: what a check of anything that lists them (the docs' errno table) reads, so it is the same on every host — `os.constants.errno` is the HOST's list (Windows has no `EDQUOT` or `ESTALE`).
- Single-errno questions, the only home of an errno literal: `isPathAbsentError`, `isNoSuchEntryError` (`ENOENT` alone, for a site where a path component that is a file must stay loud), `isAlreadyExistsError`, `isUnresolvableLinkError` (the link resolves to nothing: absent, `ELOOP`; every other errno is a fault, the device class included — `UNKNOWN` with it, which libuv `src/win/error.c:172` answers both for a network share that is not there and for credentials the share refused — and so are Windows' ambiguous `EINVAL` and `ENAMETOOLONG`, which libuv answers for several Win32 errors each), `isFinalPathUnanswerableError` (`EISDIR`, `ENOTSUP`, `EOPNOTSUPP`: a volume that cannot answer a native realpath at all), `isInvalidArgumentError`, `isNotARegularFileError`, `isWouldBlockError`, `isTimedOutError` (`ETIMEDOUT`: a spawn given a `timeout` ran out of time), `isOutputOverrunError` (`ENOBUFS`: a child wrote past its caller's `maxBuffer`), `isBrokenPipeError` (`EPIPE`: the reader of a written pipe has gone), `isProcessGoneError`, `isSymlinkUnsupportedError`, `isRenameContentionError` (`EPERM`/`EBUSY`/`EACCES`: a rename racing a scanner). Whether an error is a filesystem fault at all is `fsFaultOf(e) !== undefined`.
- `prefixMessageOnce(error, prefix)` - prefix a message in place, once per error object — for a seam a retried item passes through more than once, without re-reading the message to find out.
- `PathEscapesRootError` (on `./path` too) - what `safePath.joinUnderRoot` throws; recognise it with `isVatError(error, PathEscapesRootError.code)`.

Never dispatch on `error.message` — the repo's ESLint config refuses `.message.includes(…)` and friends under `packages/*/src`. Prose is for humans and changes when it is improved; a code changes only when the meaning does.

### Entry identity — `@vibe-agent-toolkit/utils/io`

- `sameEntry(a, b)` - `'same' | 'different' | 'unknown'`: are two paths ONE entry on disk (case aliasing on APFS/NTFS, a link and its target, two links to one target)? Judged by a `bigint` `lstat` `dev:ino` (plus a link's target `stat`), or by an NFC-lowercased real path where the filesystem reports `ino` 0. An entry the OS refuses to examine is `unknown`, never `different`; an absent entry is `different`.
- `isInsideByIdentity(child, ancestor)` - `'inside' | 'outside' | 'unknown'`: does some directory above `child` (which need not exist) answer `sameEntry` to `ancestor`? Strict: an entry is not inside itself.
- `entryIdentities(entry, side)` - the `Identity[]` an entry answers to (`{ id }` or `{ foldedRealPath }`; `[]` when absent). Throws an `FsFaultError` on the `side` the caller names (`FsSide`) when the OS refuses to examine the entry.

### Readable-tree proof and copy — `@vibe-agent-toolkit/utils/io`

One walk serves both, so the proof and the copy can never disagree. Its options (`TreeWalkOptions`): `links` (`LinkPolicy`) — `'follow-contained'` takes a link as what it points at, inside the root only (a link out throws `CopyLinkEscapesSourceError`, `COPY_LINK_ESCAPES_SOURCE`; a link back into the walk throws `DirectoryWalkRevisitedError`, `DIRECTORY_WALK_REVISITED`), `'preserve'` keeps a link as a link and never examines its target — and an optional `filter(relative)` whose excluded entries are never stat'ed, opened or listed. The one special-file policy: a named pipe, socket or device (or a link to one, or one swapped in after the listing — each file is judged by `fstat` on the handle that is then read) is refused unopened as an `FsFaultError` of class `wrong-type` (`EFTYPE`).

- `proveTreeReadable(root, { links, filter?, side })` - before a verb writes anything, list every directory and open every file of the directory it is about to read (a root that is not a directory is refused by its listing, `ENOTDIR`, as `copyTree` refuses it); the first refusal, in listing order, is an `FsFaultError` on the `side` the caller names (`ProveTreeReadableOptions`), origin `content`, naming the entry.
- `refuseEscapingLinks({ root, subtree?, skip?, placement, side, flavor, tree, within, consequence })` / `treeContainment(root, candidate)` / `treeChain(root, path, flavor)` - refuse (`COPY_LINK_ESCAPES_SOURCE`) a tree holding a symbolic link that may not be kept, naming the link. Every directory is walked at its REAL path, so a link is judged where it lives, never through an in-tree alias of its directory. `placement`, `side` and `flavor` are required: `side` is whose filesystem a fault on the walk belongs to, and `flavor` is the path rules the tree's links are read under (`HOST_PATH_FLAVOR` for a real tree). Every link is first walked hop by hop by `lstat` and `readlink` alone (`treeChain`, the one resolver, exported for a caller that must judge a path below a root the same way) — a network, absolute, drive-relative or `\\?\` text anywhere on the chain (held to BOTH flavors' rules, since the tree is untrusted), a climb above the root, or a chain longer than the kernel's hop limit is refused before the kernel resolves anything (a Windows kernel asked to resolve `\\host\share` offers the operator's NTLM credentials to that host); a chain that returns to a link it has already met with the same text pending is a cycle and resolves to nothing, like a dangling link. `in-place` (a tree read where it stands) then refuses a link whose chain resolves outside `root` and accepts one that resolves to nothing; `relocated` (a tree an install copies, link text verbatim) holds each link to two more locks, because where a link leads at the source proves nothing about where its text leads once copied: its text is WALKED (`linkTextRefusal`) and must be relative, never rise above the root, pass through no other link, and end at something that exists; AND the kernel's own resolution must exist and be inside the root — a link that resolves to nothing is the same refusal, not a filesystem fault. It is the one check behind a cloned skill source and a local-directory install, both of which keep a link as a link. The link policies are `follow-contained`, `preserve` and `refuse` (a tree that must hold no link at all — one the archive module extracted); the walk `lstat`s its ROOT, so a root that is itself a link is judged by the same policy as every entry under it
- `assertLocalChain(path, within, flavor)` / `followedStat(Sync)(path, within)` / `requireFollowedStat(Sync)` / `followedKind(Sync)` / `followedRealpath(Sync)` / `realpathNative(Sync)(path, within)` / `isLinkChainRefusedError` / `untrustedTextRefusal(text)` / `untrustedLinkRefusal(linkPath, text)` / `isWithinUnder(path, root, flavor)` / `win32FoldedName(name)` / `HOST_PATH_FLAVOR` - `link-following.ts`, the ONE module that asks the kernel to follow a link (enforced by: `local/no-link-following-fs`, which also flags a `symlink` made with no type — Node on Windows follows the target to pick one; its allowlist of operator's-own-path files pins each file's exact count of such calls, asserted both ways). Every follower takes `within`, the tree the path is crawled in: the walk starts at that root's real path (resolved once per process) and reads only what lies beneath it, by `lstat`/`readlink`, on every host; a path that IS the operator's input passes itself and the kernel answers it. Under win32 rules a link text is local only when relative or drive-absolute: every other spelling is a network or device path, and a chain through one (or drive-relative, or past the hop limit) throws `LinkChainRefusedError` (code LINK_CHAIN_REFUSED, held by `LINK_CHAIN_REFUSED_CODE` on the main barrel only; class `refused`, its side from its context in `classifyFsFault`; `fsFaultOf` and `linkResolutionFault` read it as a fault). A probe the OS refuses on the way is thrown raw, never a pass. A chain to nothing is `undefined`/`absent` (or the kernel's `ENOENT`, `ELOOP` for a cycle, from the `require` and realpath forms). `untrustedTextRefusal` / `untrustedLinkRefusal` are the one text rule an untrusted tree's link is held to under both flavors (`network`, `absolute`, `drive-relative`, `unportable` — a NUL, or a component ending in a dot or a space — and `climbs-out`); `isWithinUnder` matches a subpath, ordinal-case-folded under win32 (`win32FoldedName`)
- `withPlaceKindSnapshot(root, run)` / `withoutPlaceKindSnapshot(run)` - the brackets a run opens around its walks. Inside `withPlaceKindSnapshot` (a run that writes nothing under its tree) the link-chain walk `lstat`s each component strictly beneath `root` once and reuses its kind, an absent one included, and answers a walk that read no link from the walk's kept answer; a refusal is never kept, and a kept link that is no longer one, or is gone, when its text is read is dropped and the walk taken again. A snapshot opened inside one that already covers its tree uses that one; anywhere else it starts empty (a skill's link walk opens its own). It is the run's one memo of what stands where: `FsLookupCache.probe` keeps none. `withoutPlaceKindSnapshot` (a run that writes) asks the kernel for every component, shadowing any enclosing snapshot, so the run sees its own writes. Async-scoped (`AsyncLocalStorage`). Every shared write primitive (`writeFileUnder`, `makeDirectoryUnder`, `replaceFile`, `removeEntry`, `renameFileAtomic`, `renameFileAtomicAs`, `copyTree`, `copyRegularFile`, `applyTreePlan`, `extractArchive`, `mkdirSyncReal`, `mkdirSyncRealAs`) refuses a write beneath an open snapshot's root (`WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE`, a defect: the run was declared read-only); a write outside it goes ahead. `withWalkPlaceKindSnapshot(root, run)` is the bracket of a synchronous walk that writes nothing anywhere (a skill's link walk): it also keeps each component outside `root`, for the walk alone, and refuses every write
- `copyTree(source, root, relative, { links, filter?, side, onto })` - copy the directory `source` to `relative` under `root` (`''`: onto `root` itself) by that walk, each file from the handle the walk judged, with its mode; each directory gets its source's mode `| 0o700`, so a read-only source never becomes a copy nothing can fill or remove. Takes the proof's options (`ProveTreeReadableOptions`): a read the OS refuses is a classified fault on the `side` the caller names, as the proof's are; a write failure is the raw errno, for the caller's boundary to classify. `root` is a directory the caller made or its user named: made with its parents when absent, adopted when a real directory, and `EEXIST` when a link (to a directory included) or a file stands AT it; what is ABOVE it is the caller's and is followed, unexamined. Every directory between `root` and the copy must be a real one (made when absent): a link or a file there is a `source` fault (`occupied`) naming it. So a copy INTO a tree that holds copied content — links kept — names that tree's root, and is then never made through one of them.
- `copyRegularFile(source, root, relative, { side, reading, existing, writing })` - copy ONE regular file to `relative` under `root`, as `copyTree` copies one: opened without blocking and judged by `fstat` on that handle (a special file refused unread), its bytes from that handle, its mode kept. The copy is made as `writeFileUnder` makes a file, through the same code: real directories only (made when absent), an exclusive create, bytes and mode set on that handle — never through a link; `existing` decides a regular file already there. A refused read is a classified fault on `side` (origin `content`) whose action reads `read <reading>`; an entry in the copy's way is a `source` fault (`occupied`) naming it; any other write failure is the raw errno. The one single-file copy (`copyFile` is banned by `local/no-destructive-fs`).
- `readRegularFile(path)` - a file's bytes through a handle opened without blocking: `EFTYPE` for a link or a special file, `EISDIR` for a directory, raw for the caller to classify.
- `FollowedWalk` - the cycle guard of every other following walk whose output has one path for a file, built with the side its tree is on (`new FollowedWalk(side)`; a refused realpath in `enter` is an `FsFaultError` there): `enter(dir)` on the root and each directory recursed into; a directory reached again under a second spelling (a link back into the tree) throws `DirectoryWalkRevisitedError` instead of recursing until the path length runs out.

### Tree changes: plan, then apply — `@vibe-agent-toolkit/utils/io`

Every recursive remove, rename or copy of a destination goes through these two calls. A verb describes what it wants as `TreeChange`s — `replace` (a `TreeFill`: `copy` from a source with a link policy and filter, `write` into the empty staged directory with its declared `reads`, or `link` to a target), `replace-file` (its `FileContents`: bytes, or a function called when the file is staged — after every earlier change of the plan has staged, so an archive of a tree the plan stages is a change of that plan) or `remove` (with an optional `keepIfSameAs`) — each with an `Ownership` of what is there (`must-be-free`, `force`, `vat-made` with a `recognise` returning an `OwnershipVerdict`, `vat-state`) and a `label`.

- `planTreeChanges(changes)` - takes every destination in its canonical spelling (`safePath.resolve`) and decides every change with no side effect, into a `TreePlan` of `PlannedChange`s (`existing`: `EntryKind`; `action`: `PlannedAction` — `create`, `replace`, `remove`, `keep` or `subsumed`, with a `reason`). A remove aliased (by `sameEntry`, never by name) to a replace or an earlier remove, or inside another change's destination, is `subsumed`; a remove whose `keepIfSameAs` names an entry `same` or `unknown` to it is kept, and so is every remove that holds (or cannot be proven not to hold) a kept entry. A destination whose `lstat` answers absent is believed only when its parent's listing agrees (`requireConfirmedAbsent`). Any other two active changes over one tree are refused `TREE_DESTS_OVERLAP` — the calling verb's defect (by identity; by spelling where the outer destination is absent). `unknown` identity is never a refusal (an `ino`-0 filesystem answers it for every pair). Refusals, coded: `TREE_DEST_OCCUPIED` (`must-be-free` over anything but an empty directory), `TREE_DEST_NOT_OWNED` (`vat-made` disowned, with the recogniser's reason), `TREE_DEST_HOLDS_SOURCE` / `TREE_SOURCE_HOLDS_DEST` (a copy source, or a `write` fill's `reads`, that is or lies inside the destination, or holds it). Every `copy` source is proven readable on the fill's declared `side` (required: an input, VAT's staging, or a copy already in user state). `plan.describe()` is the dry run: one `<action> <label> <dest> [(reason)]` line per change.
- `applyTreePlan(plan, { afterSwap? })` - stage every new entry beside its destination, park every previous one (`.<base>.vat-staged-<random>.previous`), swap, run `afterSwap`, then remove what was parked. A failure before finalize rolls back so every destination is byte-equal to before (a case-aliased directory back under its on-disk spelling); a parked entry is never deleted on a failure path, and one that cannot be put back makes the error `TREE_ROLLBACK_INCOMPLETE` — `TreeRollbackIncompleteError` (`cause`: the failure; `parked`: where each is; `stranded`: each `TreeRollbackStranded` destination), the one shape of that code, which a caller undoing its own `afterSwap` writes throws too. The primitive's own faults are `FsFaultError`s on side `destination` (a copy source's read stays `source`); a `write` fill's raw errno is `destination` only when it names a path under the destination's parent — an input the callback read is rethrown raw, for the verb's boundary. A thrown failure is never mutated: what a failure path could not clean up (a staged entry, a parent it made, a replaced tree beside a failed remove) is recorded beside it — `suppressedFaultsOf`. A parked replaced tree that cannot be removed is a `TreeChangeWarning` coded `TREE_CLEANUP_INCOMPLETE` in `ApplyResult.warnings`; for a `remove` it is a thrown `destination` fault naming the parked path. Removal makes a read-only tree owner-writable first.
- `applyTreePlanOrLeftover(plan, { afterSwap? })` - `applyTreePlan` for a verb that reports a change it finished even when what it parked could not then be deleted (an uninstall, a clear): a failure before the commit (every swap made, `afterSwap` run) rolled back and is thrown; one after it is returned as `ApplyOutcome.leftover` (a `destination` fault naming the parked entry), never thrown.
- `renameFileAtomic(from, to)` - one rename (a file or a tree); under win32 `EPERM` / `EBUSY` / `EACCES` is retried up to 6 tries, backoff 50·2ⁿ ms. Raw errno out. `renameFileAtomicAs(purpose, from, to)` is the same with its `IoPurpose` stated (`null`: none), for a rename outside the root
- `writeFileUnder(root, relative, contents, { existing, writing })` - write a file VAT composes into a tree it is building (one whose source may have shipped links) without ever writing over or through what is there: each directory component must be a real directory, the file is created exclusively; `existing: 'replace'` removes a regular file of that name first (remove, then create — not one step: a create that then fails leaves no file, and its raw errno), a link or directory always refuses (`FsFaultError`, side `source`, origin `content`, class `occupied`, naming the entry). `copyRegularFile` is built on it.
- `makeDirectoryUnder(root, relative, writing)` - the directory half of `writeFileUnder`: make `relative` under a tree VAT is building, component by component, adopting real directories and refusing a link or file standing where one goes (a recursive `mkdir` would follow the link out of the tree).
- `requireTestScratch(root, what)` / `TEST_USER_STATE_UNDER` - the fail-closed guard every resolver of user state under the home directory passes its root through: throws when a test process named the tree user state may be in (the shared vitest setup does, in every tier) and `root` is outside it. Unset, it does nothing.
- `refuseSharedTempState(root, what, remedy)` - the same guard's other half: throws when a test process armed it and `root` sits directly in the temp directory (`<tmpdir>/.vat-cache`), one directory every process on the machine shares. One level deeper (a test's own scratch) passes.
- `VAT_CACHE_DIR_ENV` - `'VAT_CACHE_DIR'`, the variable that moves VAT's cache root; read by `vatCacheRoot` (`@vibe-agent-toolkit/utils/io`) and unset by `scratchTmpdirEnv`.
- `replaceFile(dest, contents)` - write a temp beside `dest`, then `renameFileAtomic` over it: a failed write leaves `dest` byte-equal. Keeps the file's mode, and refuses a file a write in place would be refused on (a read-only one) before writing anything — the rename alone would replace it; writes through a link, which stays a link. Raw errno out.
- `withTempDir(prefix, work)` / `disposeTempDir(dir)` - a fresh directory under `normalizedTmpdir()`, always disposed of; the work's error is rethrown unchanged, a disposal failure recorded beside it (`suppressedFaultsOf`). When the work SUCCEEDED nothing is thrown: it returns `TempDirOutcome { value, leftover }` — `leftover` required, `undefined` when the directory went, else the `environment` fault naming the directory, for the verb to report as the one `TREE_CLEANUP_INCOMPLETE` warning beside its finished work. `disposeTempDir` answers `undefined` when gone, else that same leftover fault — and refuses (`TEMP_DIR_OUTSIDE_TMPDIR`, a defect, nothing touched) any directory not strictly under the temp directory, since it makes a read-only tree writable before deleting it.
- `disposeTempDirSync(dir)` - `disposeTempDir` for a process on its way out (a signal handler, an `exit` listener), where no promise settles: synchronous, the same refusal and the same `undefined`-or-leftover answer, no mode repair, and a short bounded retry of a transient refusal (`EBUSY`/`EPERM` while a just-terminated child lets go on Windows).
- `disposeTempDirAfterFailure(dir, failure)` - for a temp directory handed back on success and removed only when the work failed: disposes of it and records a disposal fault beside `failure` (`suppressedFaultsOf`), never thrown in its place; the same `TEMP_DIR_OUTSIDE_TMPDIR` refusal as `disposeTempDir`.
- `recordSuppressedFault(error, fault)` (main barrel) - record `fault` (a leftover found while `error` was being handled) beside `error`, off its cause chain, for `suppressedFaultsOf` to read back; a thrown non-object gets a `process.emitWarning` instead.
- `suppressedFaultsOf(error)` (main barrel) - the faults recorded against a thrown error, and against every error on its cause chain (bounded, cycle-safe), while each was being handled — a leftover the failure path could not remove — so a wrapper thrown in the failure's place (a rollback-incomplete error, a verb's re-wrap) still carries them. Recorded beside the error, never on its cause chain, so never its classification; a thrown non-object gets a `process.emitWarning` instead. The CLI publishes each as a `TREE_CLEANUP_INCOMPLETE` warning naming the leftover.
- `isTreeChangeResidue(name)` - whether a directory entry is the primitive's own staged, parked or discarded entry, which a listing beside a destination must skip.
- `isParkedTreeEntry(name)` - whether a directory entry is a parked previous entry (`….vat-staged-<random>.previous`): the residue a sweep may remove, since a staged entry may be another process's change in flight.

### Directory crawling — `@vibe-agent-toolkit/utils/crawl`

- `crawlDirectory()` / `crawlDirectorySync()` - gitignore-aware directory walks
- `NEVER_CRAWL_GLOBS` / `BUILD_OUTPUT_GLOBS` - the standard exclusion sets
- `UnreadablePolicy` - the REQUIRED `unreadable` option on every crawl (and on `gitLsFiles` /
  `gitLsOthers` under `./git`): `{ refuse: { root, remedy, side } }` throws `DirectoryListingRefusedError`
  with an adopter-facing, root-relative sentence when a directory cannot be listed — coded `FS_FAULT`
  and carrying the classified fault (on `side`) as its `cause`. A crawl's required `outputs` — the trees
  the calling verb writes, `[]` for none — is the one declaration of which side a fault is on: a
  directory that is an output, lies inside one or holds one (the base of a project a build writes
  into included) is the destination's, any other is on `side` (`settleCrawlRefusal`, for a caller
  that settles a crawl's refusals itself; `onCrawlOutput(path, outputs)`, for a verb that reads a tree
  it may itself have written earlier in the run — `vat build`'s plugin phase reading `dist/skills` —
  and must ask the same declaration which side that tree is on);
  `{ degrade: (refusal) => … }` keeps walking and hands the gap to you to report. There is no
  default — a shorter list nothing can tell from a complete one is the failure this option exists
  to prevent, so the caller states which answer is honest for its lane, and an omitted policy is
  refused up front by name.
- `rootListingRefusal(error, dir)` - for a caller that asks whether a scan ROOT exists before
  walking it: the `DirectoryRefusal` a failed `stat`/`readdir` of `dir` stands for, or `undefined`
  when it is simply absent (`ENOENT`/`ENOTDIR`) — never `existsSync`, which calls an untraversable
  parent absent.

Glob *pattern inspection* is a separate entry, `./glob`, and stays that way: `./glob` is dependency-free and reaches only `node:path`, whereas crawling reaches the filesystem, `git`, and `picomatch`.

### Pattern expansion — `@vibe-agent-toolkit/utils/expand`

- `expandFilePattern(pattern, { directory, dotFiles, throughLink, unreadable })` - the files in `directory` that a `glob` pattern names,
  relative to it, forward-slashed and in one order on every machine. An absolute pattern may be answered with absolute
  paths: resolve each answer against `directory`. It applies no ignore rules, so a build's output counts; for the files
  that belong to a project use `crawlDirectory`. An absent directory gives nothing. `**` enters a `directory` that is
  itself a link only with `throughLink`. The `glob` library leaves out, in silence, the files of a directory the system refuses to list. Here the caller decides:
  `unreadable: 'refuse'` throws, `{ degrade }` is handed each error and gets the files that could be reached.

### ESLint rules — `@vibe-agent-toolkit/utils/eslint`

A safety helper is only as good as its enforcement: `safePath.join()` prevents a class of Windows bug precisely once — the moment someone writes `path.join()` instead, the helper's existence has bought nothing. So the 21 rules that direct code to these helpers ship with them, on their own subpath:

```js
// eslint.config.js
import vat from '@vibe-agent-toolkit/utils/eslint';

export default [
  vat.configs.recommended,
];
```

`configs.recommended` registers the rules under the `@vibe-agent-toolkit` namespace and turns on the cross-platform safety core (18 of the 21 — three rules are opt-in). Most rules auto-fix, and every message names the replacement and the subpath it lives on. Rules that ban a primitive take an `exemptFiles` option naming the file that implements *your* wrapper; there are deliberately no built-in exemptions.

**[Full rule table, severities, and exemption semantics →](./eslint/README.md)**

Requires ESLint 9+ (flat config). `eslint` is an **optional** peer dependency and adds nothing to the entries above: an ESLint plugin is data, not code that runs — the rule modules export plain objects and none of them `require('eslint')` — so this subpath reaches no Node builtin and no third-party package at all, and installing `utils` for `safePath.join()` alone pulls in nothing extra.

Shipping them here rather than as a separate `eslint-plugin` package is deliberate: one install, one version, and no way for a rule to name a helper signature the installed `utils` no longer has.

## License

MIT
