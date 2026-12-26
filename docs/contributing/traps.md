# Traps — failures that look like something else

A trap is a failure whose first reading is wrong: the gate says green and nothing ran, the test says
red and the code is fine, the number is precise and measures the wrong thing. Each entry names the
trap, the **tell** that identifies it, and the **remedy**. Add one whenever a session loses time to a
mechanism that will bite the next person; keep it to the mechanism (no session logistics, no
adopter names, no one-run numbers unless the number is the tell).

Where an entry names a rule, the rule is in the root [`CLAUDE.md`](../../CLAUDE.md); this page
holds the *why it looks like something else*. Routing for other kinds of statement:
[`content-routing.md`](content-routing.md).

## The gate

### `vv validate` and the pre-commit hook replay a cached failure as if it ran

vibe-validate caches red as well as green. After a flaky failure, a bare `vv validate` (or the
pre-commit hook, which never forces) returns the identical failure — same `durationSecs`, same
output paths — with `isCachedResult: true`, having executed nothing. Worse, a replayed red can
print `❌ Validation failed` and still **exit 0**. `bun run validate` is exempt: it always carries
`--force`.
**Tell:** a duration identical to the previous run, or near zero; `isCachedResult: true` in the YAML.
**Remedy:** `bun run validate` (never bare `vv validate` for a verdict); run the failing file alone
to get its real cost before touching any timeout.

### A red parallel phase names the wrong step

When a step in a `parallel: true` phase fails, vibe-validate 0.20 kills its siblings and reports the
first rejected step **in config order** — and a killed step counts as rejected. A duplication red
can be summarised as "Dependency check failed". The phase-level `failFast` field is accepted and
ignored.
**Tell:** the named step's output shows it was killed (no error of its own, cut off mid-run).
**Remedy:** read every step's printed capture (CI's failed-step output prints them all); keep
long-running or blame-sensitive steps (ESLint) in a serial phase.

### `--force` busts vibe-validate's cache, not turbo's

Every test step is `turbo run test:*`, and turbo caches independently. `vv validate --force` can
report `GATE_EXIT=0` with all three test phases replayed and zero test processes started.
**Tell:** per-phase durations — integration or system tests "passing" in under a second.
**Remedy:** `bun run test:unit -- --force` (and the other tiers) and read `Cached: 0 cached`; a real
unit run is minutes, not seconds.

### `Cached: 0 cached` says nothing about ordering

Turbo's `dependsOn: ["^build"]` means dependencies' builds only, never the package's own. Without
the package's own `build` in the list, `cli#test:system` runs against yesterday's `dist/` while the
gate reports every task executed fresh. The cross-package case — `resources`' system tests spawning
the `cli` binary, where a workspace dependency would make a cycle — needs a
`<pkg>#test:<tier>` entry naming the producer in `turbo.json`; `checkBuiltOutputEdges` fails the
gate until it is there ([writing-tests](../writing-tests.md#reading-a-packages-built-output)).
**Tell:** dozens of system-test failures whose messages describe code that was deleted hours ago.
**Remedy:** grep the log for the build's line number versus the test's before believing a
system-test verdict; `bun run build` before a standalone system run.

### A wrapper's exit status is never the gate's

`bun run validate 2>&1 | tail` reports `tail`'s status; a script ending in `echo "EXIT=$?"` reports
the `echo`'s. A failed gate arrives as "completed (exit code 0)".
**Tell:** wall-clock far below a real run; a status that disagrees with the log's own `failedStep:`.
**Remedy:** `bun run validate > "$LOG" 2>&1; echo "GATE_EXIT=$?"` and read the marker *inside* the
log, never the wrapper's status.

### A stored verdict belongs to a tree hash, not to a timestamp

A log's `EXIT=0` proves a run passed on the tree it ran on. Comparing changed-file mtimes to the
log's finish time cannot decide whether that is your tree — a file touched during a six-minute run
is older than the log and still inside it.
**Tell:** you are about to commit on a verdict you did not watch finish.
**Remedy:** `bun run vv snapshot` prints the working tree's hash and its stored verdict; match it to
the `🌳 Working tree:` line in the log. Equal hashes is the proof.

### A second vitest in the same worktree reds the cache tests

vibe-validate's nested-cache tests key on the working-tree hash; any concurrent writer into the tree
(a second vitest's output dirs, coverage) turns a hit into a miss. The failing subset varies run to
run.
**Tell:** `expected undefined to be true` on `isCachedResult` with a different set of tests each
time; 34/34 when the file runs alone.
**Remedy:** never run two suites at once in one worktree; re-run the file alone before diagnosing.

### `openPopulationCache()` returning `undefined` is "the cache declined", not "the hashes differ"

Under parallel unit-test load the first call can return `undefined` (the git tree-hash call did
not answer) while the second keys fine; `expect(first?.cache.treeHash).toBe(...)` then reads as a
value mismatch.
**Tell:** `expected undefined to be '<hash>'` on the left of a cache assertion; 20/20 in isolation.
**Remedy:** read an `undefined` there as a keying refusal; re-run with `--force`; the fix, if it
recurs, is to make the function distinguish "no store selected" from "keying failed".

### `pgrep -f` matches the loop that is waiting

`until ! pgrep -f "bun run validate"; do sleep 15; done` never exits — the pattern is an argument
of the waiter's own command line.
**Tell:** a wait loop still spinning while the log's final line is present.
**Remedy:** capture `PID=$!` and `while kill -0 "$PID"`, or run the job in the background and let
the harness notify.

### A CI failure with no error text is a rerun candidate

Turbo emits a task's output as one group on completion; a task killed by the runner prints nothing
but `script "build" exited with code 1`.
**Tell:** no `error TS…`, no failure summary, one platform only, the sibling platform green on the
same commit.
**Remedy:** `gh run rerun <run-id> --job <job-id>` before reading a line of code; only a reproduced
failure is a defect.

### A gate step's verdict can vanish from the CI log

vibe-validate captures a failed step's output to files and summarises it through an extractor that
keeps only lines carrying an error keyword (`error`, `failed`, `at `, a `file.ts:12` reference). A
verdict without one — `NEW unused export: …`, `STALE allowlist entry: …` — is dropped, and the log
ends at `script "unused-exports" exited with code 1`. Three STALE entries once surfaced only because
the export NAMES contained `Error`; the next round's did not, and the same job reported nothing.
**Tell:** `errorSummary` in the YAML state is bun's one "exited with code" line, with `durationSecs`
showing the step ran.
**Remedy:** the validate workflow's `Print failed step output` step (`bun run
print-failed-step-output`) prints every capture verbatim after a failure; read that block, never the
summary.

### The coverage thresholds were seeded on the wrong platform

`vitest.config.ts` thresholds were written by `autoUpdate` from a local macOS/Node 24 run, and the
`coverage.yml` job that enforces them runs Linux on the Node floor, which counts different branches:
77 % locally was 76.99 % there, and no local run could reproduce the red.
**Tell:** `Coverage for branches (76.99%) does not meet global threshold (77%)` in the coverage job
only, green locally.
**Remedy:** the job is the only writer (`COVERAGE_RATCHET=write`) and fails on its own diff when a
threshold can rise — seed from its "All files" row, never from a local number.

### A turbo-lane duration is load, not a measurement

The per-file duration ratchet was once judged inside the per-package turbo lanes. On the 4-core
ubuntu runner a 120–540 ms file read as 1 000–3 055 ms there — 3–9× — and six consecutive CI
runs each crossed a different handful of unlisted files (22 distinct, none twice), while turbo's
kill-on-first-failure showed exactly one per run. Seeding from the turbo number then tripped the
stale line (a tenth of it) on the next quiet local run: no single `measuredMs` satisfied both
environments once the multiplier passed 10×.
**Tell:** `OVER BUDGET` naming a different file each run, at a duration several times what the file
takes alone; `exited with code 130` for the packages that never reported.
**Remedy:** the ratchet is judged only by the three serial root configs (`fileParallelism: false`)
— in CI, the coverage job — and seeded from that job's log with
`bun run seed:test-tier-budget <tier> <log>`. Do not re-attach the reporter to a per-package
config, and do not seed from a turbo log or a `bun run test:<tier>` capture.

### A hook timeout is decided on the timer side

vitest decides a `beforeAll`/`afterAll` timeout on its own timer; the hook's `try/catch` never sees
it. Raising `hookTimeout` guesses against an unbounded quantity (Windows scheduling plus antivirus
per unlink), and `rm(..., { maxRetries })` adds backoff to a failure that was slow, not fast.
**Tell:** all assertions pass, the hook times out, Windows only, a scratch dir that deletes in
milliseconds when idle.
**Remedy:** `removeScratchDir()` from `@vibe-agent-toolkit/utils/testing` races its own timer inside
the hook budget; every unit-tier teardown uses it.

### Reproduce CI by scrubbing `claude` from `PATH`

CI has no `claude` binary. A test that drives the skill-test harness without stubbing preflight
shells out to `claude --version`, passes on a developer machine, and exits 2 on CI.
**Tell:** green locally, exit 2 in the first CI minute, only on harness tests.
**Remedy:** stub preflight (`packages/agent-skills/test/skill-test/preflight-stub.ts`); before
reporting green, run the whole gate with the directory holding `claude` removed from `PATH`. And
never assert on wording a subprocess (git, the network) produced — only on what VAT emits.

### Reproduce a Linux-only filename red on macOS with a case-sensitive image

APFS is case-insensitive by default, so a fixture whose spelling differs from the path under test
passes locally and reds only on the ubuntu runner.
**Tell:** ubuntu red, macOS green, anything filename-shaped in the assertion.
**Remedy:** `hdiutil create -size 512m -type SPARSE -fs 'Case-sensitive APFS' -volname CSTMP
cstmp.sparseimage && hdiutil attach cstmp.sparseimage -mountpoint "$PWD/csmnt"`, then
`TMPDIR="$PWD/csmnt" bunx vitest run <file>` — every `normalizedTmpdir()` fixture lands on the
case-sensitive volume with no test change.

### A POSIX-absolute literal is not absolute on Windows

A fixture root written as `'/proj'` has no drive letter, so `safePath.resolve('/proj', x)` on the
Windows runner yields `D:/proj/x` and every expectation spelled `/proj/...` fails there and only
there. Nothing local reproduces it, and a Windows run that dies at an earlier gate step hides it
until that step is green.
**Tell:** Windows-only red whose diff is the same path with a drive prefix on the received side.
**Remedy:** build the root from the real temp root — `safePath.join(normalizedTmpdir(), '<name>')`
— and derive the expectation with `safePath.join(root, …)`, never a template literal. Model:
`packages/resources/test/okf/config.test.ts`.

## Builds and `dist/`

### `tsc --build` emits `dist/` despite type errors

There is no `noEmitOnError`, so a package with a type error still writes fresh output. A consumer
package's tests then run against a `dist/` nobody chose.
**Tell:** a non-zero `tsc` exit followed by a green (or red) cross-package result.
**Remedy:** a passing build is a precondition for any consumer-package test; if `tsc` errored, the
consumer result is uninterpretable. Restoring a file with `mv` also skips the rebuild — rebuild
explicitly after any revert.

### Vitest resolves a cross-package import to the other package's `dist/`

Vitest's `resolve` config has no `alias` for workspace packages, so `@vibe-agent-toolkit/agent-skills` imported
from `packages/cli/test` is the built `dist/`. A source change — or a deliberate mutation — is
invisible to another package's tests until `bunx tsc --build <pkg>` runs. The mirror image is worse:
a test can keep pinning a bug you fixed months ago, because its `dist/` never moved.
**Tell:** a standalone cross-package run is green right after a schema or barrel change.
**Remedy:** `bunx tsc --build packages/<pkg>` before trusting any cross-package result, and say so
in the writeup. A green standalone cross-package test is evidence the *stale artifact* is
compatible, nothing more.

### `tsc --build` never prunes output for a deleted source

Incremental `--build` (and `--clean`) leaves an orphaned `.js` behind when its `.ts` is deleted;
turbo then bakes the orphan into a cache blob that replays forever, even across `rm -rf dist`. A
second shape is a 0-byte emit of a file that still exists.
**Tell:** an import of a symbol that no longer exists resolving anyway; `find packages -path
"*/dist/*" -name "*.js" -size 0` non-empty.
**Remedy:** every package `build` routes through `tsc-clean-build.ts` (rimraf first);
`turbo run build --filter=<pkg> --force` overwrites a poisoned blob.

### A relative-path build script is invisible to turbo's graph

`"build": "tsx ../dev-tools/src/tsc-clean-build.ts"` imports `@vibe-agent-toolkit/utils` at run time,
but turbo's task graph only sees `package.json` dependency edges, so `utils#build` is not guaranteed
to finish first.
**Tell:** an intermittent `does not provide an export named …` for a symbol that exists, in one
workflow and not another on the same commit — naming a different package and a different symbol
each run, which is the signature of a schedule, not of a broken export. The same message comes from
a reader that imports a `dist/` file while `tsc` is rewriting it in place: `tsc` truncates, then
writes, so the file is zero bytes for an instant (a sampler caught a zero-byte `dist/index.js` in 9
of 24 rebuilds of a 12-module fixture). That is why `clean-build.ts` emits into a staging directory
and renames each file into place.
**Remedy:** the dependency the script needs must be a manifest edge; treat a build race between two
workflows on one commit as scheduling, not language.

### `bun run` uses a different shell on Windows

With `&&` in a script, `bun run` delegates to a POSIX shell on macOS/Linux and to Bun's own shell
on Windows; the two disagree on an unmatched glob (POSIX passes the literal through, Bun errors
`no matches found`).
**Tell:** a `build` script green on macOS, Linux and a cold local build, red on Windows CI in the
first two minutes.
**Remedy:** quote globs in scripts and pass `rimraf --glob` explicitly; only Windows CI can see
this.

### The `vat` wrapper picks its binary from the cwd, not from its own path

`packages/cli/dist/bin/vat.js` is a context-detecting wrapper: cwd inside a VAT repo → that repo's
`bin.js`; cwd with `vibe-agent-toolkit` in `node_modules` → the packaged copy; neither → the global
install. An absolute path to a worktree's wrapper run from the main checkout executes the main
checkout's build, with no banner.
**Tell:** "the fix didn't work" and "the fix works" from two cwds; a missing subcommand that the
worktree definitely has.
**Remedy:** invoke `packages/cli/dist/bin.js` directly to verify a change; `VAT_DEBUG=1` prints
`Context: dev|local|global`. Vary cwd or binary, never both.

### The Bash tool's cwd persists — and is sometimes reset to the main checkout

A `cd packages/x` silently invalidates every later repo-root-relative search (zero hits reads as
"does not exist"). In a worktree session the harness also resets cwd to the **main** checkout after
some calls; a relative `turbo run build` then rimraf'd main's `dist`, and a bare `git` answers about
a different branch's history, confidently.
**Tell:** a sweep returning 0 hits for something edited minutes ago; a build error naming a path
outside your worktree; git numbers that disagree with an instrument you trust.
**Remedy:** prefix every command with an absolute `cd`; `git -C <abs-worktree>`; before anything
destructive, `pwd && git rev-parse --abbrev-ref HEAD` in the same call.

### Turbo's strict env mode makes every `VAT_*` selector inert

`turbo.json` runs in strict env mode, so a `VAT_*` variable set in the shell never reaches a vat
process spawned by a turbo task unless it is declared in `globalEnv`. An A/B arm selected that way
through `bun run build` measures the default arm and looks clean.
**Tell:** two arms with identical output; `turbo run build --dry=json` shows `"passthrough": null`.
**Remedy:** declare the selector in `globalEnv` (hashed — `passThroughEnv` would let arm A's cache
serve arm B); prove reachability with the runner's dry-run, not its docs.

### `vitest.setup.js` strips every `VAT_*` / `VV_*` variable

The setup file deletes them before any test loads (allowlist: `VAT_SKILL_TEST_E2E`), so an
env-driven negative control is a green that disabled nothing.
**Tell:** `VAT_CACHE=0 bunx vitest run <file>` passes tests that assert cache hits.
**Remedy:** drive test controls through constructor options (`new ParseCache({ enabled, env })`),
never `process.env`; confirm a control's positive twin is non-zero before trusting its negative.

### A schema-only store file is not a working cache, and file size is not a tell

The store is on by default and the projection is the only lane. A run that brackets a crawl with
nothing to store still writes a store: zero rows, exit 0, a schema-only `projection.db` that looks
like a working cache, and pure overhead. The store lives at
`<cache root>/<namespace>/` (`VAT_CACHE_DIR`, else `<normalizedTmpdir()>/.vat-cache`), not under the project unless that variable puts it there.
**Tell:** a `.db` file of exactly schema size; a "cache" that never changes a timing.
**Remedy:** before believing a null result from a feature, enumerate every input the feature is
AND-ed behind; proving one switch took effect proves nothing about the ones you did not set.

### Two checkouts of one VAT version serve each other's facts from one cache root

The cache namespace is the VAT version alone, so every checkout of one version shares the namespace
and the store under whatever cache root they share. Two worktrees on the default
`<tmpdir>/.vat-cache`, one with an extractor edit and one without, are served each other's rows: a
key one of them filed is covered for the other, and the edited code never runs on it. `bun run
vat` (the gate's `vat` steps and a hand run alike) gives each checkout its own `VAT_CACHE_DIR`
(`packages/dev-tools/src/run-vat.ts`, a value already set passes through); running
`packages/cli/dist/bin/vat.js` or an installed `vat` directly does not.
**Tell:** a warm run in one worktree disagrees with a cold run of the same tree, or an extractor
edit changes nothing until `vat cache clear`; the run's facts were filed by the other worktree.
**Remedy:** run VAT from a checkout as `bun run vat`; otherwise set `VAT_CACHE_DIR` per checkout
or clear the cache.

### `--no-cache` must reach every cache, and a store must evict

`VAT_CACHE=0` / `--no-cache` once bypassed the parse cache and still wrote the projection store; and
the store, keyed on the whole-repository tree hash, grew by a full extent per edit with nothing
reclaiming it. `projectionStoreSelected()` now vetoes on any off spelling of `VAT_CACHE`
(`parseEnvBoolean`, never a truthiness test or a literal `'0'`), and `writeExtent` prunes to the
three most recent trees per root inside its own transaction — a TTL would have reclaimed nothing,
since every extent is minutes old.

The blob tier took the same lesson a release later, and the tell was subtler: it is **79% of the
store's rows** (153,245 of 193,605 on a 12,602-file adopter tree) and extent eviction could not
attribute a single one of them, because a blob fact belongs to bytes rather than to a tree. Its
"bound" was the release namespace rotating, which is not a bound — and the day the store became the
default was the day that stopped being survivable. `writeBlobFacts` now keeps the most
recently held content keys whose recorded bytes fit a byte budget (a write re-stamps every key it holds), with a ledger
table of its own recording each key's bytes; a key count was the first bound, and it let a corpus of large files hold
many times the disk a corpus of small ones did.
**Tell:** a cache directory growing on every edit; a `.db` written under `--no-cache`; a tier whose
eviction policy is a sentence about something else rotating.
**Remedy:** a new cache joins the existing veto and the existing eviction; a tier that cannot be
attributed to the existing key gets its own manifest rather than an exemption; `auto_vacuum` is set
before the schema is created or it never applies; and a bound that would hold only for artifacts
created after it shipped adopts the existing ones instead of claiming a ceiling it does not have.

## Tests that prove nothing

### A fixture that cannot distinguish the two answers

When two lanes answer one question differently, every fixture where the answers coincide makes the
suite blind on that axis — sixteen passing install tests could not tell "frontmatter `name`" from
"directory leaf" because every fixture named the directory after the skill. Scale does not help: a
265-file corpus with 2 reference links cannot observe a reference-ordering break.
**Tell:** a test comment that explains away a surprising value ("the directory is named X, not Y").
**Remedy:** name the two competing answers, grep the fixtures for a case where they differ, and
write it first — that is the failing test. Assert the inverse too.

### A fail-closed fix makes the neighbouring positive test vacuous

Widening the set of inputs that answer "yes" (fail closed, error, conflict) means every existing
test whose expected answer is "yes" stops discriminating — the fix satisfies it for free.
**Tell:** a suite that gets greener after a hardening change with no test added.
**Remedy:** after any change that makes a predicate answer "yes" more often, grep for positive
assertions of that answer and give each a paired negative or move it inside the region the blanket
does not cover.

### A test written from a reviewer's diagnosis can guard nothing

A reviewer's finding has two parts — the class and the mechanism — and they fail independently. A
test written from the stated mechanism (a `.strict()` rejection echoing a key) passed with the
sanitizer deleted, because the schema was `.passthrough()` and the real route was zod's enum error
quoting the received value.
**Tell:** the new test stays green with the fix reverted.
**Remedy:** execute the route against `dist` before writing the assertion; always run the reversion
and state how many tests it reds.

### An absence pin must name the route the deleted code used

A pin that a package's lookup cache answered zero probes was true before the deletion too — the
package had never called `probe()`; the deleted line used `fs.stat`. Pin the syscall itself (the
`fs.lstat` work counter, or a spy on the call the deleted code made). And a mutant written as a dynamic
`import()` misses a `vi.spyOn` on the default export's property.
**Tell:** the pin is green at the pre-change commit.
**Remedy:** `git grep <observable> HEAD -- <package>` before writing the pin; restore the deleted
code in its original idiom and watch the pin die.

### A round-trip oracle cannot prove the cache ran

Two correct full populations of an unchanged tree produce identical documents, so a byte-identical
export diff stays green under a store that never hits.
**Tell:** mutating the store to always miss leaves the "cache" test green.
**Remedy:** assert the trace of *not working* first (`contributorRuns` `toEqual([])`, a counter at
zero), then the document diff; confirm by mutation which assertion goes red.

### A reuse key is blind to ambient inputs

The projection store's reuse key covered contributor id and declared parameters; the git tracker
and `VAT_EXTENT_SOURCE` arrive through ambient context, change the rows, and appear in neither —
two runs ask one question and get each other's answer.
**Tell:** a false cache hit after changing something the API did not name.
**Remedy:** for every input, ask "would two runs differing only in this produce different rows?";
anything that answers yes belongs in the key.

### `vi.mock('node:child_process')` stops applying once the spawn moves into a dependency

Vitest externalizes `node_modules`, so a mock on a Node builtin reaches first-party files only.
After consolidating a spawn into an npm package, seven of ten tests stayed green while real
subprocesses ran; only the call-count assertions noticed.
**Tell:** a unit test that got slower (331 ms → 5 ms after the fix); only `mock.calls.length`
assertions failing.
**Remedy:** re-point the seam at your own chokepoint module, never force the mock deeper.

### A monkey-patch cannot see a named ESM import

`import { spawnSync } from 'node:child_process'` binds the function at import time; patching the
module object afterwards intercepts nothing, and an instrumentation pass reported filesystem I/O as
the whole cost of a run that was 88 % `spawnSync`. The same applies to fs counters: patch sync,
callback, promise and `child_process` APIs, dedupe wrap targets by function identity
(`fs.promises.readFile === require('fs/promises').readFile`), bucket `node:internal` loader frames
out but report them, and raise `Error.stackTraceLimit` (the default misfiles most user frames as
loader).
**Tell:** a precise attribution that does not move when the suspected code is removed.
**Remedy:** `--cpu-prof` for attribution; the lab's `io` facet for fs counting.

### Node's promise `rm` captures its `fs` functions on its first call in a process

The recursive `fs.promises.rm` walks the tree with `fs` functions it binds the FIRST time it runs
in a process. The fault harness (`installFaultFs`) patches those functions, so a per-entry `unlink`
or `rmdir` inside a removal is injectable only when no `rm` ran before the harness was installed.
After one earlier `rm` — another test in the file, a `beforeEach` that cleans up — the walk keeps
the unpatched functions: the injection never fires, the removal succeeds, and a test of a
partly-refused removal passes or fails for a reason that has nothing to do with the code under it.
**Tell:** `session.fired` is empty although `session.calls` shows the removal's own `rm`; the test
changes verdict when it is run alone or moved within its file.
**Remedy:** give a direct partial-removal test its own file, make it that file's only test, and
assert `session.fired` so a silent miss is red. Clean the scratch tree with a sync `rmSync`.

### A `toContain` prefix assertion narrows when a column is appended

`toContain('a\tfalse\tfalse\t-')` written to pin two fields kept passing after two columns landed
between them — now covering different fields than the test is named for.
**Tell:** a tab- or column-structured assertion that survived a format change untouched.
**Remedy:** assert the whole rendered line (`rendered.split('\n')` contains `line`).

### Test files are not typechecked

Every package `tsconfig.json` includes `src/` only, and `vitest --typecheck` is configured nowhere,
so `expectTypeOf` and any compile-time assertion in a test is inert, and a test helper can keep
building an old shape after fields become required.
**Tell:** `.toBeNumber()` on a string field passes; the IDE flags what the gate does not.
**Remedy:** treat a fixture helper as unchecked construction; a runtime assertion on the rendered
value is the only one that fires.

### A conditional spread defeats the excess-property check

TypeScript checks excess properties on a fresh object literal only; `{ ...(cond ? {} : { oldName })
}` carries a renamed key through `typecheck` unflagged, and the consumer reads `undefined` — a
detector silently unarmed, reporting clean.
**Tell:** a rename with zero compiler errors at the producer.
**Remedy:** grep for the old name and expect zero hits; add `oldName?: never` to the type as a
tripwire; assert the signal is *armed*, not merely that nothing failed.

### `Math.max(1, x)` is not a floor when `x` can be `NaN`

`Math.max` propagates `NaN`, and every comparison against `NaN` is false, so a "floored" threshold
becomes no threshold: `misses < NaN` never gates. `if (size < 1) return` likewise passes `NaN`
through and builds a pool of `NaN` workers.
**Tell:** a clamp in the path of a value parsed from env or config.
**Remedy:** validate with a predicate the value must pass (`positiveWhole`), fall through to the
default on refusal, and delete the stored raw value so a later reader cannot reach it.

### `String.prototype.trim()` on git stdout corrupts NUL listings

git sorts by byte value and `0x20` sorts first, so a path beginning with a space is the first entry
of `ls-files -z` — exactly where a leading trim reaches it; `show HEAD:file` loses its trailing
newline. `ls-files -s -z` is immune (mode digit at position 0), which is why the headline function
looked fine.
**Tell:** a file "not there" that `ls` shows; content one byte short.
**Remedy:** a wrapper's normalisation is opt-out per call; test with a fixture whose first path
starts with a space.

### `spawnSync`'s 1 MiB `maxBuffer` truncates without failing

A small overrun leaves `status: 0` with truncated stdout and `error: ENOBUFS`; only a large one
kills the child. `success = status === 0` returns a partial file list marked successful, and every
consumer reads the missing paths as "not there". `git ls-files -s -z` is ~104 bytes per path, so an
8,500-file tree sits at 84 % of the cap.
**Tell:** enumeration results that shrink on large trees only.
**Remedy:** pass an explicit `maxBuffer` for output that scales with the tree and always check
`result.error`; test by shrinking the cap, not by growing the tree.

### `shell: true` launders a missing binary into exit 1

With `shell: true` the spawn target is `cmd.exe`, which exists, so a missing `tsx.cmd` (bun writes
no `.cmd` shims) raises no `ENOENT` — the shell exits 1 and the harness reports `build exited 1`,
byte-identical to the compiler rejecting the fixture.
**Tell:** a harness-shaped failure on one platform since the day the test landed.
**Remedy:** spawn without a shell so the harness can fail in its own voice; resolve bin shims by
what the package manager actually writes.

### A raw NUL byte makes the file invisible to grep

Writing `\0` as a real byte instead of the two-character escape makes git and ripgrep classify the
file as binary; every grep-based sweep skips it silently, including the ones looking for exactly this.
**Tell:** zero hits for text you can see in the editor.
**Remedy:** write the escape; `cat -v` a suspect file; `validate-structure` Rule 9 catches it — a
gate that exists is not a gate that ran, so run it.

### A shared `--include` filter makes N checks one check

Five independent verifications of a rename all inherited `grep --include='*.ts'` from the plan;
the stale field lived in a `.mjs` child-process script that no TypeScript project compiles.
**Tell:** unanimous zeros from checks that share a filter.
**Remedy:** the completeness sweep for a rename is `git grep -n "<symbol>" -- .` — every tracked
file, no filter.

### A before/after diff of the shared tmpdir reads a sibling worker's files as your leak

`os.tmpdir()` is one directory for every process; a parallel vitest worker's transient
`vat-ws-build-*` appears in the after-listing as the subject's leak.
**Tell:** a leak test that flakes only under the full gate.
**Remedy:** `vi.stubEnv('TMPDIR', privateDir)` (+ `TEMP`/`TMP` on win32) so the subject's tmpdir is
its own, and filter to the subject's own prefix.

### An existence-only cache guard races every concurrent first user

`ensureModelFiles` guarded a machine-wide model cache by existence; N cold starters all downloaded
and all `writeFile`d onto the same path, and a reader in the window got a truncated model —
surfacing as ONNX's unrelated-looking `protobuf parsing failed`. CI is cold on every run; the dev
machine is warm, so local `validate` can never reproduce it.
**Tell:** two readers of one artifact disagree in the same run (seven tests fail, three siblings on
the same path pass) — the artifact is being written, not delivered wrong.
**Remedy:** publish atomically (sibling temp → `rename`); refuse a body shorter than
`content-length`.

### Write the marker your change detector reads last

The indexer wrote chunks per resource and flushed document rows after the loop; an interruption
left chunks whose hash matched, so change detection skipped those resources forever. And a forward
fix repairs no database already on disk.
**Tell:** resources present in one table and absent from its companion, never re-indexed.
**Remedy:** the write that answers "is this already done?" is the final write for the unit of work;
ship a detector for the corrupt shape alongside the ordering fix.

### A defaulted parameter is the no-op

Retrofitting a fix behind `param = []` leaves every existing caller on the old behaviour; tests
pass, `tsc` is clean, and nothing in the product changed.
**Tell:** "which call site now behaves differently?" has no answer.
**Remedy:** make the parameter required at internal boundaries; a caller with nothing writes `[]`
where a reviewer can see it. Pre-1.0 forbids the shim anyway.

### A documented remedy is not believed until it is run end to end

Three documented escape hatches on one PR were non-functional — a `files:` entry that also stripped
the link, a `severity: ignore` that no lane honoured, a lane whose detector could not fire — and
none was caught by review, a green suite, CI or Sonar.
**Tell:** a fix string that tells the user to do something nobody has done against a built artifact.
**Remedy:** run the remedy against `dist`, observe the result, and for every guard break the
production code and watch the test go red.

### A notice on stderr is not a finding

A build that dropped two files from a bundle wrote `warning:` to stderr and reported
`status: ok` with `summary.warnings: 0` in the YAML — the machine-readable contract said clean. Deleting the
stderr line left every test green.
**Tell:** a human-visible line with no counterpart in `summary`.
**Remedy:** anything worth telling a human is a `ValidationIssue` through the findings channel;
raw stderr is for progress chatter only.

### A green corpus tool can be blind to the file you changed

Four of the five enumeration lanes answer from `git ls-files`; an untracked file is enumerated by
nothing, so a snapshot → refactor → snapshot comparison reports "identical" over a genuinely
changed tree. `inventory` is the lane that does see untracked files, so the lanes legitimately
disagree there.
**Tell:** exit 0 and "all artifacts identical" after adding a file.
**Remedy:** ask whether the thing you changed is in the population the tool can see — a red test
whose mutation lands outside the population is a second green. The instrument warns on untracked
files rather than widening the crawl.

### A keyword scan cannot define a gate's population

A predicate matching "counts" classified three broken lanes as conforming (one match was a prose
comment); counting `eslint-disable … local/` directives with a tree-wide grep included the prose
that discusses them.
**Tell:** a verdict derived from a regex over source text.
**Remedy:** the scan guards completeness only (over-inclusive is safe); hand-verify each row; assert
the ratchet both ways and detect stale rows.

### Measure a gate with its own matcher, never with grep

The contraband scanner matches word, slug and phrase forms against normalised candidates; a
`grep -iE` alternation does unanchored substring matching and invented a hit inside
`es-object-atoms` in `bun.lock`.
**Tell:** a count from a re-implementation of a matcher the repo already ships.
**Remedy:** build the package and drive the exported pure function (`scanTextForContraband`) over
`git show <ref>:<file>`; print counts only.

### A hand-rolled Linter probe silently matches no config

`new Linter().verify(code, config, filename)` returns a confident zero when `files: ['**/*']` does
not opt in `.ts`, or when the filename is absolute and outside the Linter's cwd.
**Tell:** a message with `ruleId: null` ("No matching configuration found").
**Remedy:** assert a positive control first, throw on any `ruleId: null`, and copy the config shape
from `packages/utils/test/eslint/`.

### `meta.fixable` is a capability flag, not a promise

`@typescript-eslint/no-unused-vars` declares `fixable: 'code'` and emits only a *suggestion* for an
unused import; `--fix` never applies suggestions, so a converged `--fix` leaves the orphan.
**Tell:** errors surviving a `--fix` that "should" have cleaned them.
**Remedy:** a rule that created an orphan removes it itself; do not build a general
side-effect-aware unused-import rule (`sideEffects` is absent by default and ignores `node:`).

### ESLint's `--cache` replays a clean verdict a type-aware rule would now red

ESLint keys each file on its own metadata and the config, so changing a function in one file to
`async` leaves an unchanged caller's cached clean result in place: no `no-floating-promises`.
**Tell:** a lint red that appears only in CI, or only after deleting the cache file.
**Remedy:** never pass `--cache`; cache at turbo's task hash, whose inputs (the package, every
package's emitted `dist/**/*.d.ts`, the files it reaches by relative import, the config, the rule
sources, the installed linters) cover everything the lint reads.

### `dependsOn: ["^build"]` re-runs a dependent on an edit its types never saw

A task's hash folds in the hash of every task it depends on, and a build's hash changes with any
source edit, so a lint behind `^build` re-lints every dependent after a comment in a dependency.
**Tell:** `turbo run <task> --dry=json` shows a dependent's hash changing while its own `inputs` did not.
**Remedy:** when a task reads only another package's declarations, key it on them
(`$TURBO_ROOT$/packages/*/dist/**/*.d.ts` as an input), order the build outside the task graph, and
refuse to run unbuilt rather than type against `any`.

### A lint against a stale `dist/` caches a stale verdict

The lint hash keys on the declarations present in `dist/`, not on the source that should produce
them. A package lint run without the root script's build first reads whatever `dist/` holds and
turbo caches that verdict under those declarations.
**Tell:** a lint result that changes after `bun run build` with no source edit.
**Remedy:** run lint only through `bun run lint`/`lint:fix`, and typecheck only through
`bun run typecheck`, which build first and set `VAT_BUILT=1`; a package `lint` or any typecheck task
without it is refused. Never set `VAT_BUILT` by hand.

### A personal ignore hides a lintable file from turbo

Turbo hashes what git does not ignore, `.git/info/exclude` and the global excludes file included,
while the lint check mirrors only the repository's own `.gitignore` files (a finding must not demand
a commit for a personal ignore).
**Tell:** a lint verdict that survives an edit to a file only your personal excludes ignore.
**Remedy:** do not personally exclude a file ESLint lints; `--force` the lint after editing one.

### A package's external-dependency hash misses what its program reads from another package

Turbo hashes a package's own external dependencies from the lockfile. A lint program that reaches
another package's source through a relative import also reads that package's external types, and
those are not in the hash.
**Tell:** `turbo run lint --dry=json` after a lockfile change to the other package's dependency
shows the importer's `hashOfExternalDependencies` unchanged.
**Remedy:** the lint task hashes `bun.lock` itself.

### A glob with no literal prefix walks the whole tree

Turbo expands an input glob by walking from its literal prefix. `[!p]*/**/*.ts` has none, so every
run walks `node_modules`, `.git` and every other session's worktree, and a `!**/node_modules/**/*.ts`
exclusion filters matches without pruning the walk.
**Tell:** a no-change replay that takes seconds, or a task that misses when another worktree changes.
**Remedy:** name each directory (`docs/**/*.ts`), and derive and check the list.

### Turbo's hash does not include the Node version

A lint or test cached under one Node version replays under another: turbo hashes no runtime version.
**Tell:** a cached pass locally that reds in CI on a different Node.
**Remedy:** `TURBO_FORCE=true` (or `--force`) when switching Node versions.

### A workspace package in the root manifest is in every task's hash

A root `package.json` dependency on a `workspace:*` package puts that package's files into turbo's
global `hashOfInternalDependencies`, so any edit to it misses every task in the repo, including
packages that do not depend on it.
**Tell:** the `--dry=json` diff after an edit shows `GLOBAL input differs: hashOfInternalDependencies`.
**Remedy:** the root never depends on a workspace package; import its file by relative path instead
(`eslint.config.js` loads `./packages/utils/eslint/index.cjs`).

### `TIMING=all` blames the type checker on the first typed rule

Type-aware rules share one lazily built program and checker; whichever typed rule asks first is
charged for building it (`sonarjs/deprecation` leads this repo's table for that reason).
**Tell:** a typed rule at the top of the table whose own logic is trivial.
**Remedy:** read a typed rule's share as an upper bound; disable it and re-time before believing it.

### A local cache with no eviction grows without bound

Turbo's local cache, shared by every worktree of the checkout, kept every entry ever written.
**Tell:** a cache directory measured in gigabytes, mostly entries older than a month.
**Remedy:** every local cache carries an age limit and a size cap sized above the window's real
volume (`cacheMaxAge`, `cacheMaxSize` in `turbo.json`).

### A rule for a library you do not use still runs on every file

A rule aimed at AWS CDK, React or DOMPurify cannot fire here but still visits every node, and a
type-aware one forces the checker on files nothing else needed.
**Tell:** a library-named rule with nonzero time under `TIMING=all`.
**Remedy:** derive the off-list from the plugin's own rule names and descriptions, checked against
the manifests' real dependencies (`unusedLibraryRulesOff()` in `eslint.config.js`); never a hand-kept list of rule names.

### A scripted edit can print `ok` and write nothing

A heredoc that appended tests printed its own `ok`, left the file untouched, and the suite reported
the pre-existing count green; three mutations then "passed" against tests that were never there,
which reads as a test-quality problem.
**Tell:** `git status --short` does not list the file you believe you changed.
**Remedy:** make the script read the file back and assert the new symbol landed; `git status`
before trusting any result from a scripted edit; absolute paths in every heredoc.

### A module that becomes both a definition site and a barrel loses the barrel

`packages/utils/src/testing.ts` was one line, `export * from './test-helpers.js'`; a session adding
a definition overwrote it, and a published subpath silently lost every helper. The 20 red tests were
in another package; `utils` stayed green. The same edit left a duplicate `"./testing"` key in
`package.json`, which JSON tolerates.
**Tell:** `TypeError: <helper> is not a function` in another package's `afterEach`.
**Remedy:** before adding to a file whose body is `export *`, append — never rewrite; re-run
`packages/utils/test` after any `utils/src` edit; `grep -c '"\./<name>"'` after adding an exports
entry.

### Every published barrel surface is pinned in both directions

Each of the 20 published packages with a `.` barrel has a `test/barrel-exports.test.ts` that
compares the runtime export set against a recorded list through `findBarrelDrift`
(`packages/dev-tools/src/pin-barrel-exports.ts`): adding an export fails it, not only removing
one, and the recorded list must be in CODE-UNIT order (`compareCodeUnits` — uppercase before
lowercase), not `localeCompare`.
**Tell:** a `BarrelDrift` object with non-empty `added`, `removed` or `unsorted` on a package you
barely touched.
**Remedy:** `added` → add the name in code-unit order (or move the export to a subpath); `removed`
→ restore it or record the breaking change; `unsorted` → reorder. Run the one-test file before a
full gate.

### Deriving a list from an upstream package costs a pure subpath its purity

Replacing a duplicated git-env key list with a derivation from `@vibe-validate/git` dragged that
package behind the dependency-free `./testing` subpath; `subpath-purity.test.ts` caught it. The first
drift test compared the list with itself.
**Tell:** a purity test red after a "tidy" de-duplication.
**Remedy:** keep the copy; pin it with a drift test that sets a declared *superset* and asks the
real scrub what it removes.

### Editing an agent-facing skill reds a golden drift test in the last phase

`packages/vat-development-agents/test/golden/` is the approved packaged output of every skill; a
one-word description change fails `packaged-output-drift.system.test.ts`, which runs only in the
final validate phase, and the test cannot detect a stale `dist/`.
**Tell:** a red six minutes into the gate on a "documentation" change.
**Remedy:** in the same edit — `bun run vat --cwd packages/vat-development-agents build`, then
`UPDATE_DRIFT_GOLDEN=1 bunx vitest run --config vitest.system.config.ts
test/system/packaged-output-drift.system.test.ts` from that package, then `git diff` the golden and
read it: a diff that is exactly your edit is the all-clear.

### A plan's code blocks are unexecuted claims

Six of seven implementers hit the same lint failures from "use verbatim" blocks written against no
linter: `sonarjs/no-duplicate-string` (a warning, promoted to a block by `--max-warnings=0`),
`switch-exhaustiveness-check`, `concise-regex`, `import/order`, and a `prefer-structured-clone`
autofix that made a JSON round-trip test unable to fail.
**Tell:** every implementer reporting the same gate failure.
**Remedy:** put known plan defects in every subsequent brief verbatim; lint before claiming.

### A test that stubs `HOME` still writes the real Claude config

`vat` resolves the Claude directory from `CLAUDE_CONFIG_DIR` first and from `$HOME/.claude` only when
that is blank. A developer's shell that exports `CLAUDE_CONFIG_DIR` therefore aims every install,
uninstall and clear at their live configuration, whatever `HOME` a reproduction or a test stubbed —
and unsetting the variable is no escape, because the fallback is the real home. A second way in: the
fault-matrix driver's `runVerb` undoes the case root's env stubs when it returns, so a second verb in
the same test runs against the ambient environment. Each has installed a fixture plugin into a live
Claude config, exit 0, with nothing in the test output to say so.
**Tell:** a directory or registry key named after a test fixture under the real
`~/.claude/plugins/`; an install test that passes without ever creating its fake home.
**Remedy:** three guards now stand, and each fails closed. The shared `vitest.setup.js` replaces
`CLAUDE_CONFIG_DIR` with a scratch path under the temp directory for every worker and sets
`VAT_TEST_USER_STATE_UNDER`; every resolver of user state under the home directory passes its root
through `requireTestScratch` (utils) and throws when that variable is set and the root is outside
the temp tree — `getClaudeUserPaths`, the user scope of `resolveSkillTarget` for every target, and
`FileSessionStore`'s default directory (a path-only suite lifts it explicitly, and says why); and
`runVerb` throws when the case root's stubs are gone — call `makeCaseRoot(root)` again before a
second verb. For a hand reproduction none of these apply: export `CLAUDE_CONFIG_DIR`, `HOME`,
`TMPDIR`, `TEMP` and `TMP` to scratch, and `--dry-run` once to read the printed destinations.
`packages/claude-marketplace/test/test-env-guarantee.ts` asks the guarantee in the unit, integration
and system lanes. A new resolver of a `homedir()`-derived root that VAT WRITES under goes through
`requireTestScratch` too; a download cache nothing destructive touches (the ONNX model cache) does not.

### `vi.stubEnv('HOME', …)` does not move `os.homedir()` in a unit test

On POSIX the unit tier runs in the threads pool, and a worker thread's `process.env` is a copy:
assigning `HOME` there changes what JavaScript reads from `process.env` and nothing `os.homedir()`
reads, which is the process's own environment. A unit test that "points HOME at a temp directory"
and then calls code using `homedir()` is still on the developer's real home. (The integration and
system tiers fork, where the assignment reaches the process; Windows forks every tier.)
**Tell:** a path assertion built from `homedir()` on both sides passes with or without the stub; a
`requireTestScratch` refusal naming the real home from a test that stubbed `HOME`.
**Remedy:** mock the module — `vi.mock('node:os', …)` returning a stubbed `homedir`, as
`packages/utils/test/skill-targets.test.ts` does — or pass the directory in (`baseDir`, `cwd`).


## Git and worktrees

### A git child inside a hook inherits the outer commit's repository

git exports `GIT_DIR` (often the relative string `.git`), `GIT_INDEX_FILE`, `GIT_PREFIX`,
`GIT_WORK_TREE` into hook children; a `spawnSync('git', …)` that inherits them operates on whatever
the outer `git commit` was operating on, and a relative `GIT_DIR` re-resolves against the child's
cwd. Under worktrees the two disagree by construction, and `vat resources validate` runs two levels
inside `git commit`.
**Tell:** a well-formed, confidently wrong answer about the wrong repository.
**Remedy:** delete (never set to `''`) the inherited git variables before targeting a caller-supplied
path; the `rev-parse` that decides which repository is the most important call to clean.

### Strip what git sets, keep what the operator set

`GIT_CONFIG_PARAMETERS` (git's own `-c` channel) and the hook-imposed variables are safe to strip;
`GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`/`GLOBAL`/`SYSTEM` are the operator's documented env-only
configuration — how CI points `github.com` at a mirror. Over-stripping made the clone go to the
internet instead of the mirror, silently.
**Tell:** an integration test that rewrites a remote via `GIT_CONFIG_COUNT` stops firing.
**Remedy:** a blacklist framed as "everything that could redirect git" is patched reactively
forever; frame it as "what git sets for a child".

### `git merge-base --is-ancestor` says a squash-merged tag is not an ancestor

A squash merge creates a commit whose tree is identical to the branch tip but whose graph position
is unrelated; `--is-ancestor` and `git cherry` (patch-ids) both report a gap that does not exist.
**Tell:** "7 patches not in main" minutes after a squash merge.
**Remedy:** `git diff <tag> <squash-commit> --stat`; empty means lossless.

### `git checkout -- <file>` reverts the whole uncommitted diff

In a repo that batches every task uncommitted, reverting a one-line probe with `git checkout --`
wipes the whole file's real work back to the last commit.
**Tell:** the next run fails with an import error for something you wrote an hour ago.
**Remedy:** `git diff -- <file>` first; strip the probe line by hand.

### A registry read right after a publish reports packages missing that are there

npm's read replicas lag the write by minutes, unevenly per package; a sweep seconds after
`Publish to npm` reports a false partial publish that looks exactly like a real one. It also
makes a quick re-run of `publish-packages` try a package that is already out, which npm refuses.
**Tell:** a missing count that shrinks on each poll.
**Remedy:** poll `https://registry.npmjs.org/<name>` every ~30 s until the missing set is empty or
stops shrinking; a stable count over minutes is the real failure. `npm view` adds its own cache.

### A package first published as an RC keeps `latest` on that RC, and `latest` cannot be removed

npm gives a brand-new package's first publish the `latest` dist-tag even under `--tag next`, so a
package added during an RC series installs that RC for everyone who asks for it unversioned.
`npm dist-tag rm <pkg> latest` is refused with E400: the tag can only be moved, by the next stable
publish or `npm dist-tag add <pkg>@<stable> latest`. A 404 for a few minutes after a green publish
is npm's asynchronous processing ([above](#a-registry-read-right-after-a-publish-reports-packages-missing-that-are-there)),
not a failed publish; on top of it the CDN serves a package document for `max-age=300` keyed on
the full URL, so a read needs a unique query parameter to see past it. A package whose every
version was unpublished answers 200 with only `name` and `modified` (sometimes
`time.unpublished`): that is "not on npm", like a 404.
**Tell:** `npm view <pkg> dist-tags` shows `latest` older than `next` and a prerelease.
**Remedy:** none until a stable release; publishing a placeholder stable is not the fix. The
registry guard (`npm-registry-guard.ts`) reports it as a warning on every RC and, after a stable
publish, fails if any package's `latest` is not the release or its `next` is older, printing the
`npm dist-tag` commands.
A package removed from the repository stays on npm: the guard fails until it is deprecated
(`npm deprecate <pkg> "<message>"`). The guard never writes to npm (an owner ruling); run from a
maintainer's machine, both commands need a one-time password.

### An npm token placeholder hides a failed trusted publish

`setup-node` with `registry-url` writes `_authToken=${NODE_AUTH_TOKEN}` to an `.npmrc`. npm leaves an
unset variable as that literal text, so it believes it holds a token. When the OIDC exchange fails,
which npm logs only at `verbose`, it publishes with the junk token and reports a registry refusal
instead of `ENEEDAUTH`.
**Tell:** a trusted publish that fails with a registry error and no `ENEEDAUTH`.
**Remedy:** no `registry-url` and no `NODE_AUTH_TOKEN` in a job that uses trusted publishing.

### An accepted-risk ignore register rots silently

`osv-scanner.toml`'s reasons were written against a tree that moved: 11 of 17 entries were dead,
and VAT's own `overrides` block was pinning the one vulnerable version the register blamed on an
upstream range.
**Tell:** the dependency-audit job green because every advisory is listed.
**Remedy:** now enforced. Every entry needs an `ACCEPTED_ADVISORIES` row naming its package and
exact versions; `check:osv-ignores` (full tier) holds entries, rows and `bun.lock` together, and
the dependency-audit job's `check:osv-scan` judges an empty-config scan, so an unused, expired or
out-of-scope ignore fails it. Still manual: re-checking each `reason` and its blocker by its
`ignoreUntil` date, and checking the patch line, not only the latest major, before accepting.

### Deleting a workspace skill through the API means versions first

`DELETE /v1/skills/{id}` fails while any version remains; `GET /v1/skills` lists the vendor's
built-in document skills in the same list as yours, with bare ids and old `created_at`.
**Tell:** a delete that 4xxs on a skill you can list.
**Remedy:** delete each version, then the skill; name ids explicitly in any delete script, never
"everything in the list"; verify by re-listing, not by the delete's own status.

## Product mechanisms that mislead

### A Commander variadic option eats the positional

`--param <values...>` on a command with an optional `[path]` positional keeps consuming argv into
the option array, so `vat resources query 'SQL' --param a docs/` answered about the repo root at
exit 0. `process.argv.includes('--verbose')` has the same root: it matches the word anywhere,
including a directory named `rag`.
**Tell:** a command answering about the wrong tree, or printing another command's help.
**Remedy:** a repeatable single-value option with a collector; the source-sweep test
`no-variadic-cli-options.test.ts` refuses any variadic declaration.

### A population source is bound to one tree

A population source is bound to the project root and its git tree hash; asking it about a
build-output directory asks a question it cannot answer and can write the output's membership under
the project's extent key. The failure looked like a stale count.
**Tell:** `expected [ …(2) ] to deeply equal [ Array(1) ]` where the received value is
`<root>/out/<skill>`, not a second copy of the root.
**Remedy:** read the received value, not the count. The run population enumerates a root other than
its home for that root, under that root's own oracles, so post-build validation needs no walk.

### A glob is a net, not a declaration

`PACKAGED_UNREFERENCED_FILE` exempts a declared `files:` dest; a glob `source: "extras/**/*"`
inherited the exemption and shipped a README into a bundle with no finding.
**Tell:** a never-package default that a glob bypasses.
**Remedy:** apply never-package defaults to glob expansion; let an explicit path override; make sure
the escape-hatch fixture is one the glob would also have matched.

### `readdir()` returning `null` once meant two different things

"No such directory" and "I was refused" both read as absent, so a permission refusal produced a
green scan and an `--exclude`d directory broke a valid link. The `no-blind-catch` lint and
`isPathAbsentError` exist because of this class.
**Tell:** a catch that discards the error and returns the same value as the not-found case.
**Remedy:** `if (isPathAbsentError(e)) return null; throw e;` — a refusal is never absence.

### SonarCloud "Coverage on New Code" is always zero

Automatic analysis never runs the tests and nothing uploads a report to it — there is no
`sonar-project.properties` and no sonar step in any workflow. Codecov (`coverage.yml`) is the
coverage authority.
**Tell:** `0.0%` on every PR regardless of tests.
**Remedy:** read Codecov; read Sonar's New / Accepted / Hotspot counts instead.

### `NOSONAR` does nothing under SonarCloud automatic analysis

Automatic analysis reads the code without the project's suppression configuration, so a `NOSONAR`
marker or an "accepted" argument in the PR leaves the smell counted. The only thing that moves the
number is removing the smell at its cause.
**Tell:** a smell still listed after the directive landed.
**Remedy:** fix the cause; the bar is New, Accepted and Security Hotspots all zero in the PR comment.

### A subpath module's re-exports flap by platform under knip

A package that publishes subpaths (`./io`, `./path`, `./testing`) but names only `src/index.ts` as a
knip entry has every other subpath module judged as an ordinary file. A symbol that module re-exports
is then attributed through the re-export chain in a walk order that differs by platform: the same
tree reported `io.ts › isPathAbsentError` unused on macOS and used on Linux, and a both-ways
allowlist made the disagreement a red on whichever side did not seed the entry. Breaking an import
cycle in the package did not change the answer.
**Tell:** an unused-exports STALE/NEW pair on CI only, naming a re-export in a file that is a
`package.json` `exports` target.
**Remedy:** derive the workspace's knip `entry` from `exports` (`sourceEntriesOf` in
`packages/dev-tools/knip.config.ts`, which reads a bare string, the `import` condition and the
`default` condition — the first cut read only `import`, so the three `{default, types}` packages
got no entries and the flap stayed open there) — a public entry's exports are API surface and are
never reported — then `bun run unused-exports --prune`.
