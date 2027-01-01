# Resource Scanning and Object Caching

**Status markers used throughout:** ✅ shipped — 🔷 proposed, not yet built.

## 1. Overview

Every VAT resource-scanning verb (`vat resources scan`, `vat resources validate`, `vat audit`,
`vat skills build`, ...) asks the same question before doing anything expensive: *has this exact
content been parsed before?* How cheaply that question can be answered depends on two things: whether
the corpus lives inside a git working tree, and whether VAT has a stable identity to persist a "what
changed" manifest against between runs.

This document covers the **input side** — discovering what bytes exist and reading them cheaply and
correctly. See [Resource Projection](./resource-projection.md) for the **output side** — what gets
built from those bytes, the schema it's stored as, and how that result is cached.

## 2. The scanning taxonomy, and the rule it is scored against

### 2.1 The rule — declared here

**The population a VAT command scans is `tracked ∪ (untracked ∧ ¬ignored)`: what a commit made right
now *would* contain.** That is a repo-wide obligation, not a per-caller preference. A brand-new,
uncommitted, un-ignored file MUST be visible to any crawler; a command that cannot see one has a
**defect**, not a narrower scope. A gitignored path is never part of a prospective commit and stays
out, so the exclusion binds the same way the inclusion does.

This repository has no ADRs — a decision lives in an architecture document, in `CHANGELOG.md`, or in
the docstring of the thing it governs. So this section is where that rule lives, and it is a binding
statement rather than a note. [Command Population Matrix](./command-population-matrix.md) scores
every command against it, cell by cell; this paragraph is the standard those cells cite.

**Three bounds the rule does not claim**, each an open question in that document rather than a silent
extension of this one:

- **Packaging populations — what *ships* — are not settled by it.** `vat claude plugin build` copies
  tracked files only and warns about the untracked files and skill directories it leaves out, by declared intent. Under the set
  above an untracked-not-ignored skill *would* be in a commit and so should ship; under "you ship what
  you committed" it should not.
- **Populations with no git behind them are not settled by it.** Outside a working tree neither
  "tracked" nor "ignored" exists, a `.gitignore` sitting there is inert, and the population is
  whatever the globs admit. That is today's behaviour; this section does not ratify it.
- **A population that is deliberately build output is a different subject.** `vat claude marketplace
  validate` reads `dist/`, which is normally gitignored, and must — a verify verb that could not see
  what was built would be useless. The exclusion half above governs the **source corpus**, not a tree
  whose whole purpose is to be generated.

### 2.2 The taxonomy

| state | in a git working tree? | does VAT see it today? |
|---|---|---|
| git-tracked, clean | yes | yes — always |
| git-tracked, dirty (edited, uncommitted) | yes | yes — always |
| git-untracked, not gitignored | yes | **yes — required by §2.1**. Every `crawlDirectory`-backed scanning lane passes `includeUntracked: true`; the routes that never consult git at all see it incidentally |
| git-ignored | yes | **split, and the split is deliberate** — the scanning lanes never scan them (§3.1); the projection's `filesystem` extent always does |
| non-git entirely (SharePoint, OneDrive, iCloud, `~/.claude/*`, ...) | no | yes, via filesystem crawl — no git shortcut available |

**The untracked row used to read "depends on the caller", and that inconsistency is what §2.1
resolves.** `gitLsFiles()` (`packages/utils/src/io/git/git-utils.ts`) spawns `git ls-files -z` by
default — tracked files only. Passing `includeUntracked: true` adds `--cached --others
--exclude-standard`, pulling in untracked-but-not-ignored files too, and *keeping* the fast path,
unlike `respectGitignore: false` which costs the whole walk and also admits ignored files.
`crawlDirectorySync()` (`packages/utils/src/io/fs/file-crawler.ts`) still defaults
`includeUntracked` to `false` — it is a general-purpose crawler with callers that are not scanning a
corpus — so each scanning lane sets it: `ResourceRegistry.crawl()`
(`packages/resources/src/resource-registry.ts`) and `crawlOneBase()`
(`packages/cli/src/commands/skills/skill-discovery.ts:97-116`) both do, the latter with a comment
noting skills must be discoverable before being committed.

**Demonstrated, not merely reasoned about** (2026-08-16, against the pre-rule code): on a two-file
repository with one committed and one uncommitted markdown file, each carrying a broken link, `vat
resources validate` reported `filesScanned: 1` and one finding (field names as that build printed them; today's report calls the count `examined`). The uncommitted file's broken link
was not missed *quietly* — it was invisible, and the command exited green about the half it could
see. That measurement is the evidence behind §2.1, and it is what the registry's
`includeUntracked: true` now fixes on the default lane; §3.4's opt-in projection lane reaches the
same population by a different mechanism.

If `gitFindRoot()` finds no repository, or `gitLsFiles` returns `null`, `crawlDirectorySync` falls
through to a manual `fs.readdirSync` walk (`file-crawler.ts:239-417`) — the non-git lane, §3.2.

**The gitignored row is why the git lane cannot simply replace the projection's `filesystem`
extent.** That extent exists precisely to model "Claude sees gitignored build output that the git
extent cannot" (zones §2, and `filesystem-extent.ts`'s own header), and it is the only contributor
that can ever write `gitignored: true` — the `git` extent enumerates `tracked ∪ (untracked ∧
¬ignored)` and so emits `false` by construction. A tree snapshot (§3.1) excludes ignored paths by
design, so it can accelerate the *tracked* portion of that extent and nothing more. Sourcing the
ignored remainder is §6 work, not something §3.1 already covers.

## 3. Two lanes, two cost models

### 3.1 The git lane

Git is already the source of truth for a working tree's exact state. Three git-plumbing facts make
this lane structurally cheaper than a filesystem crawl, and none of them are VAT inventions:

- **`git ls-files -s`** returns every tracked path and its *index* blob SHA in one call, no per-file
  stat. Cheap, but the SHA it returns names the committed bytes — for a dirty file that is stale, not
  what's on disk.
- **A deterministic, dirty-corrected tree snapshot closes that gap.** `@vibe-validate/git`'s
  `getGitTreeHash()` (`packages/git/src/tree-hash.ts:188-327` in the `vibe-validate` repo, published
  to npm as `@vibe-validate/git`) copies the real git index to a process-scoped temp file, runs
  `git add --all` against it via a `GIT_INDEX_FILE` env override (the real index and working tree are
  never touched), then `git write-tree` against that temp index. The result is a real, immutable git
  tree object whose blob SHAs reflect **actual on-disk content** for every tracked and
  untracked-not-ignored path — dirty files included, correctly. This property (a tree snapshot's blob
  SHA for a dirty file matches its actual on-disk content, not the stale committed-index SHA) was
  verified directly against `write-tree` itself, against this repo: `git hash-object` on a dirtied
  tracked file matched the blob SHA inside the resulting write-tree, differed from the committed-index
  SHA, and two separate `write-tree` calls against the same dirty state returned the identical tree SHA.
  - **Not `git stash create`.** An earlier iteration of this design assumed stash was the mechanism.
    It is not, deliberately: a stash is a commit object, and every commit carries an
    author/committer timestamp baked into its hash. Git commit timestamps have one-second granularity,
    so two `stash create` calls against byte-identical content produce the **same** commit SHA within
    one second and a **different** one across a second boundary — intermittent nondeterminism, which
    is arguably a worse failure mode than a reliably different result would be, since it makes the bug
    look like a flake rather than a mechanism. `write-tree` has no timestamp field at all.
    `@vibe-validate/git`'s own source comments this explicitly as a "CRITICAL FIX" over an earlier
    stash-based approach.
  - **Untracked-but-not-ignored files are included** (via `git add --all`, no `--force`); gitignored
    files are explicitly excluded — deliberately, for the same reason resource scanning excludes
    them: checksumming secrets or build artifacts is a liability, not a feature.
- **Reading captured content immutably.** Once a blob SHA is in a tree snapshot, its bytes live in
  `.git/objects` and cannot change under that SHA by construction. Reading via `git cat-file --batch`
  (one long-lived process, fed SHAs over stdin — never one `cat-file -p <sha>` invocation per blob) is
  therefore both faster and race-free for anything the snapshot already named: no re-check needed,
  because the read source is immutable rather than merely unlikely to change.

  Measured on this repo (1,939 tracked blobs, warm OS cache, macOS): a single `cat-file --batch`
  process took 0.139s against 0.253s for a single-process read of the same 1,939 files by path — a
  modest 1.8× on this platform. `git count-objects -v` on the same repo shows most objects already
  live in packfiles (`in-pack: 33633` vs `count: 1829` loose, across 29 packs), meaning most of that
  batch read was served from a small, fixed number of already-open packfile handles rather than 1,939
  separate `open()` calls.
  That's expected to matter far more on Windows, where per-file `open()` carries NTFS
  metadata-lookup and antivirus minifilter-scan overhead that a small number of packfile reads mostly
  sidesteps. **Expected, not yet measured** — verifying this on an actual Windows box is follow-up
  work (§6).

**What's genuinely new VAT work, not inherited for free:** `@vibe-validate/git` gives VAT the tree
snapshot primitive. It does not give VAT a blob-SHA → content-key memo — no such per-file cache exists
anywhere in `vibe-validate` today (its only content-keyed cache is the whole-tree hash itself, used to
look up validation history in git notes) — and it does not give VAT the logic to diff one snapshot's
manifest against the previous run's to find exactly which paths changed. Both are 🔷 proposed, unbuilt
VAT-side work; see §6.

### 3.2 The non-git lane

No git object store exists to shortcut against — SharePoint, OneDrive, iCloud-synced folders,
`~/.claude/*`, any directory that isn't a git working tree. Reading and content-hashing every file is
the only way to know what's there; this is exactly what the shipped stage-2 parse cache already does
today (hash-on-read — see [Resource Projection §5](./resource-projection.md)).

Within this lane, whether it's worth **persisting** a manifest between runs — the non-git equivalent of
a saved tree hash — depends on whether the target has a stable identity to persist against:

- **Ad hoc** (e.g. `vat audit /some/one-off/path`): no config file, no promise anyone returns to this
  path. Crawl in memory, every run, full cost. The content-addressed *object* cache (§5) still
  applies — if the exact same bytes were seen on some other path or a prior run, the parse is still
  free — but there is no shortcut for *discovering what changed*, because there's nowhere to remember
  what the tree looked like last time.
- **Anchored** (the directory has its own `vibe-agent-toolkit.config.yaml`): a recognized, returned-to
  project. Worth persisting both the object cache *and* a resource-tree manifest analogous to the git
  lane's tree hash, so a repeat run over the same anchored root can skip re-crawling unchanged files
  the same way the git lane does. 🔷 **Proposed, not yet built** — no such persisted non-git manifest
  exists today.

### 3.3 One crawl API, two implementations — and none of it needs a columnar store

The two lanes above are cost models. The shape they should take in code is **one crawl API with two
implementations behind it**, selected by whether the root is a git working tree — not two call paths
chosen ad hoc at each site. Stated as the contract:

| | git implementation | non-git implementation |
|---|---|---|
| enumerate + content key | `getGitTreeHash()` temp index → `ls-files -s`: paths, blob SHAs, and file modes in one call | `readdir` walk + hash-on-read |
| gitignored remainder | `ls-files --others --ignored --directory` prune list (369 entries / 60 ms on an 8,496-path adopter), descend only where a lens asks | already enumerated by the walk |
| symlink detection | free for anything the snapshot described — mode `120000` arrives with the path (§4); one `lstat` per *collapsed* `--others --directory` entry, which carries no mode | per-entry `lstat` |
| cache key | `write-tree` — exact, whole-tree, free | anchored manifest (§3.2, 🔷 unbuilt) or none |

Three constraints this table encodes, each of which has already been got wrong once:

- **The git implementation is not purely git.** It must still emit `gitignored: true` rows, because
  that is the one thing the projection's `filesystem` extent exists to provide and the one thing a
  tree snapshot structurally cannot see (§2). A git lane that silently drops ignored paths would be
  faster and would delete the capability.
- **Both lanes are cacheable, but their keys differ in kind, not merely in cost.** The git lane's key
  is exact and free. The non-git lane has no free snapshot, so "is caching worth it" is a genuinely
  different question per lane and should not be answered once for both — see §3.2's ad-hoc vs
  anchored split.
- **The API is the seam that makes the choice reviewable.** Two implementations of one interface can
  be differentially tested against each other on the same root; two ad-hoc code paths cannot, and a
  divergence between them shows up only as a wrong answer somewhere downstream.

**None of this depends on a columnar store.** Sourcing (this section) and persistence (a
`FactStore` substrate) are separable: the git lane already yields a content key per path and an exact whole-tree
invalidation key, which is the entire input a persisted table would need. Doing the sourcing work
first is what makes the persistence work worth doing — and it banks most of the win on its own.

#### ✅ Built — `packages/resources/src/projection/crawl-source.ts`

`CrawlSource` is the interface; `FilesystemCrawlSource` is the incumbent walk unchanged, and
`GitCrawlSource` is git plus a bounded walk of only what git cannot see. `FilesystemExtentContributor`
takes one, chosen at the seam by `crawlSourceFor()` behind `VAT_EXTENT_SOURCE=git` — **the walk is
still the default**, because the git route reaches the same population by a different mechanism and
that is a change to measure before taking.

The git implementation composes four questions, and the last two are not optional extras — they are
what makes it return the same set rather than a faster smaller one:

1. `getGitTreeSnapshot` → `tracked ∪ (untracked ∧ ¬ignored)`, with on-disk blob OIDs.
2. `ls-files --others --ignored --exclude-standard --directory` → the prune list, descended into.
3. `ls-files --others --directory` → wholly-untracked directories, **including the empty ones** that
   appear in no tree object because git tracks content and an empty directory has none.
4. Ancestor directories derived from every path, since a tree object records files and implies dirs.

After a store miss a derivation starts two things it would later wait for: the parse thread, when a
member some parser reads is new to the store, and, from `OPENS_WORTH_A_THREAD` members, the
readability probe of each one, in a helper thread (`openAhead` in
`packages/utils/src/io/fs/open-ahead.ts`). Members here are those the git-content predicate admits
(`admitsGitContent`), so a tracked `node_modules` starts neither and is not opened. Neither reports anything: an open that succeeded is used,
and any other file is opened where it always was. A success dates from when the helper reached the
file, so a file locked or taken away between that and its keying is not seen.

**Two behaviours the parity harness forced, both of which the design above missed.** Writing the
differential test is what surfaced them, which is the argument for the seam restated as evidence:

- **A symlink is excluded from the git source, committed or not.** `crawlDirectory`'s manual walk
  runs with `followSymlinks: false` and never records a link's own path, so the filesystem extent has
  never contained one. Git reports mode `120000` like any other entry. Admitting it would have
  imported `file-crawler.ts`'s KNOWN DIVERGENCE into an extent that does not have it — silently, as
  rows that look like files whose bytes are a path string, each minting its own identity over its
  *target's* content key, which is one set of bytes charged twice by any budget summing them.

  ⚠️ The exclusion has to be **one decision, not one per source**. It shipped as two: the
  mode-`120000` drop sat in the tree-snapshot branch, and the `--others --directory` prune list —
  which carries no mode — handed untracked links straight back. It is now a single seam that both
  halves feed, each supplying only its own observation (git's mode bit, or an `lstat` on a collapsed
  entry).
- **A submodule is descended into.** It is one mode-`160000` entry whose OID is a *commit*, and none
  of its files appear in the outer snapshot; the outer walk simply reads the directory. Matching it
  means expanding it.

Verified three ways: `crawl-source-parity.integration.test.ts` differences the two sources and then
the two extents' realization rows (`path` **and** `contentKey`) on one fixture built so that each row
of the table above is reached differently by each source; five mutations were run to confirm the
right assertions redden. End to end, `vat resources scan --format json --verbose` over this
repository returns byte-identical `path + checksum` sets on both arms — 176 files.

#### ✅ The `shape` column — where "symlink detection is free" finally became true

The table above promised that mode bits arrive with the path and spare the per-entry `lstat`. For a
while they did not: `EnumeratedPath` carried `{absolutePath, contentHint}` only, the modes were
dropped at that seam, and both sources fed the same `collectRealization`, which opened with an
unconditional `lstat`. So the two "cost models" cost byte-identically for everything except
enumeration — **20,908 `lstatSync` from either source** on an 8,548-file adopter tree.

`EnumeratedPath.shape` closes it. It is `'file' | 'directory' | null`, and a source may fill it only
where it knows, without stat-ing, that the path is present, is not a symlink, and is one of the two.
`GitCrawlSource` can for everything git *described* — a snapshot entry exists because `git add --all`
stages deletions, is not a directory because a tree records blobs, and is not a symlink because every
mode-`120000` entry was excluded from membership — and for the ancestor directories derived from those
names. It is `null` for everything the source had to *walk*: ignored territory, submodule contents,
and collapsed `--others --directory` entries, where git's trailing-slash spelling comes from its own
`lstat` and cannot distinguish a directory from a symlink pointing at one. Those entries get one
`lstat` of their own, for the single question membership turns on — *is this a link?* — and the
file/directory bit that same call returns is deliberately **not** promoted into `shape`: the walk
this half must agree with reports `null` there, and answering more here would make the two sources
differ on a column whose entire purpose is that they do not.

`FilesystemCrawlSource` reports `null` everywhere. `readdir` does hand it a dirent type, so this is a
choice rather than a limit: the walk is the incumbent and the baseline every git-source number is
quoted against, and moving both arms at once would leave neither attributable.

Measured by `git-crawl-io-cost.integration.test.ts`, which now measures the extent at **two** corpus
sizes so the assertion can be equality rather than a threshold — a cost-only change cannot be guarded
by an output-level test, since a correct `lstat` produces identical rows:

| arm (1,200-file fixture) | before | after |
|---|---:|---:|
| `fs.lstatSync` | 1,205 | **4** |
| total fs + spawn | 2,449 | **1,248** |

The residual 4 are git's temp-index handling and the bounded walk of the one ignored directory, and
they are identical at 300 files. **The per-path `readFile` remains** — deferring the content key is
the other half of that file's `it.fails`, and it is not done.

One column legitimately diverges as a result: a realization built from a shape records `mtime: null`,
because every source able to skip the stat is able to precisely because it never asked the
filesystem, and no other place holds the answer — a tree object has no mtime, and the index's stat
cache is deliberately stale for a modified file. The column has always been nullable and nothing in
production reads it; the divergence is pinned in both directions by the parity suite rather than left
to be discovered.

### 3.4 ✅ The resources lane on the projection — shipped opt-in, and what it measured

`ResourceRegistry.crawl()` takes a required `populationSource`. The file list comes from the
resources population (`buildResourcePopulation`, a membership view over the same stored population
`vat resources query` reads), never from `crawlDirectory`: the walk fallback that once sat inside
`crawl()`, and the environment switch that selected it, are deleted. This section's title and the
measurements below record the opt-in period. `vat resources scan`/`validate`, `vat rag index` and
the pipeline oracles all load through `loadResourcesWithConfig`.

**`include`/`exclude` are still applied by the registry, through `populationMemberFilter`: `crawlPathFilter`
(the same compiled matcher `crawlDirectory` uses on its `git ls-files` branch) or a data claim, the same
filter the listing narrows with.** The source answers enumeration only.
That split is what makes the two lanes reviewable: a difference in the output is a difference in the
population, never a difference in what the project's globs were taken to mean.

**A source answers for any root it is asked about, under that root's own oracles.** A source that
built tree B's population with tree A's ignore oracle and filed it under **A's extent key** would be
read back and believed by the next run — worse than a wrong answer in one run. So
`ResourcePopulationSource.enumerate` takes the root and the crawl's members (its include and exclude
globs), and the run's store holds the home tree's extent only. The full population — every file under
the root read and keyed so one stored extent answers every lane next time — is built only where a
store keeps it: the home root (by the filesystem's answer, `sameDirectory`, so `/tmp` and
`/private/tmp` are one home) under a store, with `refuse`. Every other enumeration — a root other than
the home, the home with no store, and any run that degrades — is a **listing**
(`buildResourceListing`): the root's NAMES, listed once per run under its own oracles
(`RootListing`) and narrowed per crawl, so only the files the crawl's globs admit become rows, read
when a view admits them and never hashed otherwise. In a repository the names are the root's
`GitTracker` listing (`git ls-files --cached --others --exclude-standard`), never a tree snapshot:
a snapshot is `git add --all` into a throwaway index, which reads and hashes every untracked file
and fails on one file the OS will not let git read. Each name `NEVER_CONTENT_GLOBS` admits is
`lstat`ed once: a tracked file deleted from the working tree is dropped, a symlink is a declined
link, and a directory (a submodule or nested repository, one name to git) is walked for its
refusals as a stored population walks it. The listing's refusals never come from the tracker,
which asks git nothing when it opened a snapshot: the listing runs its own
`ls-files --others --ignored --directory`, whose stderr names every directory git could not open
(refused), and walks each ignored directory it collapses, pruned by `NEVER_CRAWL_GLOBS`, for its
unlistable directories (recorded). That walk happens once per listing, on the first crawl whose
`ignoredRefusals` is `record` (the resources verbs), and never for a crawl that drops those rows
(`skip`: every skills lane, `vat audit`'s included): it exists for those rows alone, and a
gitignored `.venv` makes it the largest cost a listing has. Neither walk collects a name or a link
(a link beneath an ignored directory or a nested repository is ignored, and every lane a listing
serves declines it without a row; a lane that reports ignored links, such as the marketplace
inventory, never enumerates through a listing). A tracked link a `core.symlinks=false` checkout wrote as a plain file is declined, as the
snapshot keeps it, by one index read under the listed root (never the whole repository) that
happens only when `core.symlinks` is false; unset reads as git's default for the platform, `true`
except on Windows, where Git for Windows starts with symlinks off. A conflicted path's mode is read
at the stage git prefers (2, then 1, then 3). So a listed root reports the same conditions with the
store off or on, for every crawl that records ignored-territory refusals. Paths from `ls-files` are relative to the root git ran in, never to the
repository's top level. Which declined links apply is one predicate, `declinedLinkApplies`, shared
with a stored population. Outside a repository the names are one walk that prunes
`NEVER_CRAWL_GLOBS`, as every enumerator outside a repository does (a known defect: authored
markdown under a tool-output-named directory is not enumerated). A listing touches no store key. Degrade is a refusal policy only and never picks the enumerator. It does not throw: `packaging-validator.ts`'s
`findProjectRoot(...) ?? dirname(skillPath)` legitimately lands on a build output directory in an
adopter layout with no config and no `.git` above it. And it never yields an *empty* population,
which would report a confident green over a corpus nothing looked at.

**What it changes.** The population is `tracked ∪ (untracked ∧ ¬ignored)` — §2.1's rule, reached by a
different mechanism. ⚠️ **This used to be the lane's distinguishing property and no longer is:** the
default walk now passes `includeUntracked: true` too, so an uncommitted markdown file is visible to
validation on *both* lanes. The measurements below were taken before that, and are kept as the
evidence that produced §2.1 rather than as a live description of the difference. Gitignored rows are
enumerated by the extent and **declined by this consumer**, deliberately: admitting them would start
emitting findings about files the project told git to forget.

**What it loses: committed symlinks — and this is the third symlink behaviour in the codebase, not
a variation on the two already documented in §4.** `FilesystemExtentContributor` crawls with
`followSymlinks: false`, and the manual walk under it skips symlink entries entirely rather than
recording them unresolved. So a committed symlink is enumerated by the default lane and is *not a
member at all* here.

- **In-tree target** — arguably an improvement. The default lane reaches the same bytes twice, once
  per path, and reports the same defect twice.
- **Out-of-tree target** — a genuine capability loss, not deduplication. Those bytes have no other
  path into the population, so a broken link the default lane reports goes unreported. This is the
  case that keeps the lane opt-in independently of the cost.

⚠️ `crawlDirectory`'s git branch already carries a documented known divergence about symlinks,
pinned by `packages/cli/test/integration/enumeration-symlink-divergence.integration.test.ts`. That
pin covers the git-vs-manual-walk pair. **This lane is a third behaviour and is not covered by it** —
resolving §4's proposed within-snapshot resolution is what would collapse all three.

**Measured 2026-08-16.** The counts below are the `filesScanned` field of the build that was measured; the report has since renamed it `examined`, and the same sweep renamed `errorsFound` to `summary.errors` and `status: success` to `status: ok`. The numbers are unchanged; only the labels are translated.

| subject | walker | projection | note |
|---|---|---|---|
| git repo, 1 committed + 1 untracked broken link | `examined: 1` | `examined: 2` | the untracked file's real broken link, found. ⚠️ **The walker column is pre-§2.1**; both arms are 2 today |
| git repo, 2 committed symlinks | `examined: 3` | `examined: 1` | the symlink paths are not members |
| non-git anchored corpus, 198 files / 90 HTML / 3,950 links | 112 files, 0.085 s | 112 files, 0.926 s | output **byte-identical** but for `durationSecs` |
| ...its `resource-registry:enumerate` row | 2.7 ms | 851.9 ms | **316×** |
| adopter git working tree, 1,378 resource files across 8 collections | 1.02 s | 4.99 s | **4.9×**, output byte-identical but for `durationSecs` |
| ...its `resource-registry:enumerate` row | 24.2 ms | 4,580.7 ms | **189×** |

**The adopter row is the blast-radius measurement, and it needs its precondition stated to mean
anything** — including that it, too, is a pre-§2.1 walker arm. That tree carried zero untracked files and zero committed symlinks at measurement time,
so the two lanes had no population to disagree over — "byte-identical" there is agreement on
*today's tree state*, not a property of the lanes. Re-measured with one untracked `roadmap.md`
carrying a broken link added to it, the same tree gives `filesScanned` (today `examined`) 1,378 → **1,379**,
`errorsFound` (today `summary.errors`) 0 → **1**, and the status flipped from `success` (today `ok`) to a failing one (today `findings`). **So on that adopter the flip costs
~4× wall clock and changes no finding until somebody has uncommitted work — at which point it turns
a green run red, which is the entire point of the lane.** Sizing the flip from the clean-tree run
alone would be sizing a fixture that cannot distinguish.

⚠️ **The `base` rows are NESTED inside `resource-registry:enumerate`, not additive to it** (675.3 ms
`builtin:filesystem` + 174.8 ms `blob-population:derive` = 850.1 ms of the 851.9 ms). Summing them
per arm inflates the projection arm alone and corrupts the ratio. Compare `enumerate` to `enumerate`.

⚠️ **Reading the files is not what the 4,580.7 ms is made of, and that pairing is the number that
killed git-OID read elimination — so never quote the 4,580.7 ms without it.** Measured 2026-08 on
**this** repository — a different, smaller corpus, stated so the comparison is not mistaken for a
same-tree one — reading *every* file costs **94 ms warm** (2,096 files / 26.5 MB, ≈45 µs per file).
Even crediting read elimination with the whole of that against the adopter's arm, a *perfect* result
removes **≲2%** of it. Quoted alone, the 4,580.7 ms invites an optimization that cannot pay for
itself; quoted as a pair, the arm is visibly enumeration and derivation, not I/O. §6's blob-SHA memo
bullet reaches the same bound from the syscall side (≈15% of that command's filesystem calls), and
[Content Keying and Git](./content-keying-and-git.md) carries the rest of the refutation.

**It is opt-in, and the asymmetry with `vat inventory`'s default-on selector is the point.** The
inventory flip was defensible as a default because it was provably a byte-for-byte no-op. This lane
cannot claim that, because it deliberately does not agree: it drops committed symlinks (§4), and for
an out-of-tree target those bytes have no other path into the population. It used to disagree in the
other direction too, by adding findings on untracked files — §2.1 closed that half by moving the
default walk onto the same population, leaving the symlink loss as the whole of the remaining
disagreement. That blast radius is a product call, not a correctness argument.

#### The defect this lane found: every file was being handed to the markdown parser

`parserKindForPath` routes `.html`/`.htm` to the HTML parser and **everything else to markdown**.
That is deliberate — narrowing the parse to markdown would blind the closure to references emitted
from a skill's bundled scripts — but nothing bounded it, and the `filesystem` extent enumerates a
whole tree rather than a glob. So `remark-parse` was being handed every zip, PDF and `.docx` under
the root. It does not *fail* on binary input; it succeeds, slowly.

Measured: a project of one 13-byte markdown file plus one 8 MB zip cost **4.83 s against the
walker's 0.035 s — 138×** — for the identical answer, because the zip was never a member of the
result. On the 86 MB adopter corpus above (77 MB of it PDFs and archives) the command did not finish
in five minutes at 100% CPU.

Fixed by a **content sniff, not an extension list**: a NUL inside the first 8000 characters of the
**decoded** content (git's own heuristic, counted in characters here because the sniff runs after the
decode — see §3.5) means the blob is not text, and `populateBlobs` records a `BLOB_NOT_TEXT`
condition instead of parsing. An extension rule would be a claim about a filename — a renamed archive would
still hang, and a bundled `.sh` the closure genuinely wants read shares no extension with markdown.
The blob stays keyed and stays a member; only the parse is declined, and the refusal is a row rather
than a silence. The 8 MB-zip probe went 4.83 s → 0.111 s.

**This was never resources-specific.** `vat inventory` on any plugin shipping a binary asset paid
the same cost; the resources lane merely pointed the projection at trees big enough to notice.

### 3.5 ✅ Decoding: bytes to text, in exactly one place

**The rule, declared here: every route from file bytes to text goes through `decodeTextContent()` in
`packages/utils/src/text-content.ts`, and `local/no-raw-text-decode` makes any other route a lint
error.** Like §2.1 this is a binding statement rather than a note — this repository has no ADRs, so a
decision lives in an architecture document or in the docstring of the thing it governs.

A NAME is not file content and has its own decode, in the same module: `decodeUtf8Exactly()` turns
bytes git holds for a committed path or a link's text into the text they spell, or into nothing when
they are not UTF-8 — no BOM sniffed or stripped, no U+FFFD substituted — so a name is judged as
written or refused, never re-spelled.

#### Why the seam is a `utils` primitive and not a `resources` one

Bytes-to-text is a pure function of its argument: it knows nothing about content keys, parse caches
or the projection. `readContentWithKey` in `resources` *composes* it with a raw-bytes content key, and
the key is the projection concept while the decode is not.

The placement is forced by more than taste. `resources` depends on `utils` and **`utils` must never
depend on `resources`**, so a seam in `resources` would leave `utils`' own corpus reads — an adopter's
`.gitignore` in `gitignore-checker.ts`, an adopter's `package.json` in `project-utils.ts` — with no
legal way to comply with a rule shipped from `utils`. The rule would then be widened with exemptions
until it meant nothing. Putting the primitive at the bottom of the dependency arrow is what makes the
guardrail enforceable at all. It also matters to adopters: both packages are published, and `utils`
is the primitive one, so "read a file and decode it correctly" must not require depending on the
projection layer.

`./text` is deliberately **pure** — it reaches no `node:*` builtin and no third-party package, pinned
by `subpath-purity.test.ts` — so bytes from a git blob, an HTTP body or a zip entry decode through the
same function as bytes from disk. `readTextContent` / `readTextContentSync`, which are that plus a
`readFile`, live on `./io` with everything else that touches the filesystem.

#### The defect it replaces

`readContentWithKey` called `bytes.toString('utf-8')` unconditionally: no byte-order mark, no
encoding detection, and no way to express UTF-16BE at all, because Node's `Buffer` has no such
encoding. Measured on a real `working-tree-encoding=UTF-16` checkout
(`packages/resources/test/system/git-hostile-config.system.test.ts`):

| | UTF-8 twin | UTF-16 checkout, before | UTF-16 checkout, after |
|---|---|---|---|
| bytes on disk | 19 | 40 (BOM `fe ff`) | 40 (BOM `fe ff`) |
| decoded | `# Doc\n\n[b](./b.md)\n` | `U+FFFD U+FFFD # NUL D NUL o …` | `# Doc\n\n[b](./b.md)\n` |
| blob row | yes | **none** | yes |
| headings / links | 1 / 1 | **0 / 0** | 1 / 1 |
| condition | — | `BLOB_NOT_TEXT` | — |

So VAT could not read a UTF-16 document *at all*. The reason that matters commercially is not
exotic: **PowerShell 5.1's `Out-File` and `>` write UTF-16LE by default**, so a Windows-authored
document landed squarely in the hole.

#### What is detected, and what is assumed

| input | encoding used | encodingSource |
|---|---|---|
| leading `ef bb bf` | UTF-8 | **BOM** — a fact about the bytes |
| leading `ff fe`, not followed by `00 00` | UTF-16LE | **BOM** |
| leading `fe ff` | UTF-16BE | **BOM** |
| leading `ff fe 00 00` | UTF-32LE | **BOM** |
| leading `00 00 fe ff` | UTF-32BE | **BOM** |
| anything else | UTF-8 | **assumed** |

The distinction is carried in the return value (`DecodedText.encodingSource`), not left to prose,
because a caller reasoning about a document's text deserves to know which of the two it got. The
result carries a third fact for the same reason: `replacementCharacters`, the number of U+FFFD the
decode had to substitute. `encodingSource` says the encoding was a *guess*; a non-zero
`replacementCharacters` is proof the guess was **wrong**, and all three land in the projection's
`blobs` table so a corpus can be asked how much of its indexed text is already garbage.

The count is free on the clean path: each decode is attempted in `TextDecoder`'s `fatal: true` mode
first, so only a file that genuinely failed is decoded again and scanned. A document whose own text
legitimately contains U+FFFD therefore reports `0` rather than being accused of a bad decode.

🪤 **The UTF-32LE BOM `ff fe 00 00` starts with the UTF-16LE BOM `ff fe`.** A table tested
shortest-first decodes every UTF-32LE document as NUL-interleaved UTF-16 — the same bug this section
exists to close, one encoding further down. The BOM table is ordered longest-first and a test pins
that ordering.

**UTF-32 is decoded by hand**, because no engine will. `TextDecoder` implements the WHATWG Encoding
Standard, which deliberately omits UTF-32; `Buffer` is narrower still. A loud refusal was the
alternative and was rejected on one ground: the BOM has to be *recognised* regardless, per the trap
above, so the choice was never whether to detect UTF-32 but only whether to decode it or throw having
detected it.

#### Two limitations, recorded rather than guessed around

- **BOM-less UTF-16 is not detected.** It is undecidable from bytes alone — the same byte string is a
  legal, different UTF-8 document. A NUL-density heuristic would be right most of the time and
  silently wrong the rest, and "silently wrong" is the failure class this whole change is a reaction
  to.
- **Latin charsets are not detected, and there is no windows-1252 fallback.** "These bytes are not
  valid UTF-8" is a fact; "therefore they are latin-1" is a guess, equally consistent with a UTF-8
  document carrying one corrupt byte. Malformed input decodes to U+FFFD. In practice the cost is
  small: every ASCII byte string is valid UTF-8, so only high bytes are affected.

Both are pinned as tests that state what is given up, so adding a heuristic later has to edit an
assertion rather than quietly widen a claim.

#### The binary sniff must stay downstream of the decode

`looksBinary` in `blob-population.ts` takes the **decoded string**, and that ordering is the whole
reason UTF-16 now works. UTF-16 and UTF-32 text legitimately contains NUL *bytes* — every ASCII
character in a UTF-16 document carries one — so a sniff over raw bytes classifies every such document
as binary and reinstates the defect in full. The sniff needs no encoding table of its own; it needs
only to keep running second.

#### The content key does NOT move

`computeContentKey` hashes **raw bytes** (a `sha256` key's hex is the plain SHA-256 of them, the parser
kind an unhashed qualifier in the key text), and that is unchanged. Its own docstring measures why:
`[c2]`, `[e2 82]` and `[ff]` all decode to U+FFFD, so a key over the decoded string would file three
different files under one name. The consequence worth stating plainly is that **a decoder improvement
changes what VAT can read and invalidates no cached parse** — and that two encodings of one document
are two documents as far as the cache is concerned, which is correct: their bytes differ, and
`ParseResult.sizeBytes` is a raw byte count that reaches adopter-visible rule variables.

#### What this cost, stated because it is a real regression

The old refusal was **loud**: `BLOB_NOT_TEXT`, naming the path. A silently decoded file no longer
announces itself. That loudness was once also an accidental floor under a cross-path blob-OID hint,
which could hand one path another's `working-tree-encoding` text; the hint has since been removed
([Content Keying and Git §6.3](./content-keying-and-git.md)), so every path decodes its own bytes.

#### Not every `'utf-8'` read is a content read — the line, stated once

This is the part that decides whether the guardrail survives contact. Three categories, and every
call site is in exactly one:

| category | example | whose choice was the encoding? | verdict |
|---|---|---|---|
| **1 — a document from the corpus** | an adopter's markdown, `SKILL.md`, config, JSON schema, `.gitignore`, `package.json` | nobody's; it must be **discovered** | the seam is the only correct reader |
| **2 — an artifact this project wrote** | a parse-cache entry, an external-link cache, VAT's own published manifest, an asset a package ships beside its own code | **chosen at the write** | a closed loop, not a decode |
| **3 — bytes that were never a file** | a subprocess's stdout, an HTTP response body, a Buffer this process built | the **producer's contract** | no file encoding exists to discover |

Static analysis cannot tell the three apart: `buf.toString('utf8')` looks identical whether the
Buffer came from `readFile` or from `spawn`. So the rule reports all three, and categories 2 and 3
are settled at the call site with a one-line `eslint-disable-next-line` that **names the writer or the
producer**. That gives a reviewer a falsifiable test, which is the point — *a justification that
cannot name who wrote the bytes is a category-1 call wearing a disable comment*, and "it's always
UTF-8 in practice" names nobody. `exemptFiles` is for the seam's own implementation file and nothing
else; settling a call site by adding its path there is the first step of the widening this rule exists
to prevent.

#### The guardrail, and the honest bound on its coverage

`local/no-raw-text-decode` (in `packages/utils/eslint/rules/`) bans three shapes:
`value.toString('<encoding>')`, `new TextDecoder(…)`, and `readFile`/`readFileSync` handed a text
encoding either positionally or as `{ encoding }`. The encoding test is an **exclusion** of the three
binary-to-text codecs (`base64`, `base64url`, `hex`) rather than an inclusion list of character
encodings, so an encoding spelling nobody anticipated still fires — the rule fails closed. Only a
string *literal* triggers it: without type information `buf.toString(enc)` is indistinguishable from
`n.toString(radix)`, and `readFile(p, cb)` from `readFile(p, encoding)`.

It is registered over **`packages/utils/src`, `packages/resources/src`, and `packages/rag/src`**, and
that is a scope, not a claim about the repo. Repo-wide it would fire on a dozen legitimate
`child_process` decodes and on ~350 `readFile(p, 'utf-8')` calls (130 in `src/`, 220 in tests), most
of them category 2. Widening it means migrating and justifying those, in this order:
`packages/resource-compiler/src` (5, the cheapest remaining candidate), `packages/agent-skills/src`
(22 — reads `SKILL.md`), `packages/claude-marketplace/src` (20), `packages/cli/src` (31). Test
directories are last: a fixture written and read as UTF-8 by the same test is a closed loop, not a
content read.

Inside the scope the whole exemption set is **one `exemptFiles` entry** — the seam's own
`text-content.ts` — plus these call sites, each naming its category:

| site | category | what the justification names |
|---|---|---|
| `resources/parse-cache.ts` | 2 | its own `set()` wrote the entry as UTF-8 |
| `resources/external-link-cache.ts` | 2 | its own `replaceFile()` |
| `resources/cache-namespace.ts` | 2 | VAT's own published manifest |
| `resources/link-auth/expand-macro.ts` | 2 | `macros.yaml`, an asset this package authors and publishes |
| `resources/link-auth/resolve-token.ts` | 3 | stdout of the credential helper spawned above |

What the migration bought inside `utils`, beyond consistency: a `.gitignore` written by PowerShell's
`>` is UTF-16LE, and the old read handed `ignore` a string of NUL-interleaved garbage — every pattern
silently wrong, with no error anywhere. And a `package.json` carrying a UTF-8 BOM made `JSON.parse`
throw, which `findNodeWorkspaceRoot`'s `catch` reported as "not the workspace root".

### 3.6 ✅ An enumerated path and a derived path are different kinds of value

**The rule, declared here: a path handed back by the filesystem and a path computed from text a
human typed are not the same kind of value, and only the enumerated one may be used as a key.** Like
§2.1 and §3.5 this is a binding statement rather than a note.

An **enumerated** path comes out of `readdir`, `git ls-files` or a crawl — whatever bytes the
filesystem actually holds, commonly decomposed (NFD) on macOS/APFS. A **derived** path is computed
from markdown link text, composed (NFC) as an editor writes it. For one file the two are equal on
sight and unequal as strings, so every exact-string comparison across the seam — `===`, `Map.get`,
`Set.has`, `toLowerCase()` — misses. The miss never surfaces as an error: it reads as *that file is
not there*, which is a finding, and a wrong one.

Three sites in this codebase sit on that seam. Each states its own half; this table is only the
index, so the class is navigable from any one of them:

| site | the two sides | what a miss would have cost |
|---|---|---|
| `ResourceRegistry.resourcesByPath` — `packages/resources/src/resource-registry.ts` | index filled from enumerated paths, queried with a link-derived path | no `resolvedId`, and then order-dependent bundling at packaging time |
| `fragmentIndex()` / `checkAnchor()` — `packages/resources/src/link-validator.ts` | index filled from enumerated paths, queried from link text | a miss answers `'skip'`, so the anchor is silently never checked |
| `DirectorySpellingIndex` — `packages/utils/src/io/fs/fs-utils.ts` | a `readdir` listing, indexed, judged against every component of a path taken from link text | an accented file that plainly exists reported flatly missing |

**The prohibition that bounds all three is stated once, at `toNfc` in
`packages/utils/src/path-core.ts`:** folding produces a comparison key and never a path to open,
which is also why it is not folded into `safePath.resolve`. Read it there rather than re-deriving
it — the asymmetry it turns on is not visible on the machine most of this is authored on.

Each of the three carries a `Ledger entry D7` tag naming the fix that produced it. That ledger was
never a committed document, so **this section is where the class lives**; the tags are archaeology,
not a pointer to follow. (Unrelated: `docs/validation-codes.md` has its own *decision record* D7,
about directory-index resolution. Different sequence, different subject.)

### 3.7 ✅ The projection STORE is on by default — the measurement that paid for the flip

`VAT_PROJECTION_STORE` used to select the store and default to off, on the rule that a cache's win
is a claim about cost and a default flipped before the cost is measured is a claim nobody checked.
The evidence arrived, so the default moved and the variable became an escape hatch rather than a
selector (`packages/cli/src/utils/projection-store.ts`, `projectionStoreSelected`).

`vat resources query "SELECT count(*) FROM resources"`, three runs per arm, store directory outside
the corpus:

| Corpus | Files | Store OFF | ON, cold | ON, warm | Warm |
|---|---|---|---|---|---|
| An adopter monorepo | 12,602 | 5,787 / 4,341 / 4,309 ms | 4,895 ms | 1,273 / 1,244 ms | **3.5×** |
| VAT itself | 3,257 | 1,638 / 1,412 / 1,386 ms | 1,597 ms | 600 / 573 ms | **2.4×** |

**The cold arm is never slower than the OFF arm, which is the half a flip can get wrong.**
`vat resources validate` — a narrower question over the same trees — moves less (adopter
1,949 → 1,447 ms, VAT 733 → 518 ms).

⚠️ Flipping this makes the store every adopter's problem, so the bound came first: `projection-sqlite`
bounds the blob tier as well as the extent tier — the blob tier by a byte budget over the logical bytes
of each key's rows, past which the newest keys that fit nine tenths of it are kept; see `DEFAULT_BLOB_TIER_BUDGET_BYTES` there.

🚨 **The store makes the POPULATION cheap and is never what SQL reads.** It is one database shared by
every root on the machine, so a statement run against it answered from other repositories. Each run
hydrates a fresh in-memory run database from its own populated rows instead — only the projection
tables its statements name, in canonical row order, so a warm run and a cold one answer alike — and
`projection-containment.integration.test.ts` holds it: two repositories in one store, every
relation the second hydrates equal to its no-store run.

**One scope for a whole multi-surface run.** Every lane opens its own
`withPopulationCache` bracket, because each has to be correct when its command runs alone — so a
multi-lane run opened a database and took a `git write-tree` per lane. `vat validate` therefore
holds one bracket over all its surfaces (`withRunContext`, around `runPhasesInOrder`), and a nested scope over the
same repository joins the open one. Interleaved A/B on the 12,602-file adopter tree, four runs per
arm: cold 6,140 / 4,961 ms → 5,228 / 4,281 ms, warm 3,509–3,812 ms → 3,354–3,496 ms, with
`git-tracker:initialize` falling from 132–159 ms to 57–64 ms as the second surface reads the first's
snapshot instead of taking its own.

**One admission per run.** Each file is keyed and admitted once per VAT process run, whichever
phase asks; what is held and what is read again from git is
[rule 4](./content-keying-and-git.md#decision-content-identity-is-per-source). The verb opens the run (`withRunContext()` in
`packages/cli/src/utils/resource-loader.ts`, a `RunContext { population, registry, dispatcher }`),
and every phase runner requires it; there is no ambient context. `RunPopulation`
(`packages/resources/src/projection/run-population.ts`) holds one content cache, one
`ParseDispatcher` shared by content key ([rule 4](./content-keying-and-git.md#decision-content-identity-is-per-source)), the per-file admission
facts (blob facts or a not-admitted entry, by content key) shared across views, and each root's enumeration, done
once. On a warm store hit a member is admitted from what the store holds (hydration):
`packages/resources/src/projection/stored-admission.ts` decides per file between the stored blob
facts, read through the one fact reader, and the cold read, key and parse, never a third answer, so
the resources view reads, hashes and parses nothing for a covered member and a warm run's findings
are the cold run's. `ResourceRegistry.forRun(population)` is the run's registry; each phase crawls a
`registry.view(...)` with its own base directory, config and include set, and the view computes its
own ids, duplicates, links, population conditions and parse refusals with the same code. Views
never share link objects. Skills get their views from `RunSkillRegistries`
(`packages/agent-skills/src/validators/run-skill-registries.ts`): one per project root per run,
markdown only for the one root a `vat skills validate` batch shares, `**/*.md` plus HTML elsewhere,
and a view of its own directory for a skill with no project root. This replaces the per-root
registry memo caches, which are deleted. The work counters `content.read`, `fs.stat`,
`registry.built` and `registry.admitted`, attributed per phase, hold the rule:
`packages/cli/test/system/work-counters-validate.system.test.ts` enforces it.

⚠️ **That hoist is admissible only for a verb whose phases write nothing into the tree, and is not a
free refactor**: one scope is one git snapshot for every in-process phase. `vat validate` and
`vat verify` write nothing into the tree, so no phase can miss another's output. A verb whose phases
produce files for the next to read (`vat build`) must not be hoisted this way, and is not: each of its
phases opens a run of its own, and no run spans two phases. `vat validate`'s `checks` phase is a supervised child
process OUTSIDE that scope: it takes its own git snapshot, and opens — and on a miss writes — the
projection store while the parent holds it open. `validate-checks-phase.system.test.ts` smoke-tests
that pair on a fixture: the first run's checks phase reports `population: derived` with a store left
on disk, and the next run's reports `population: store`. On a warm store the child can start during
the resources phase instead of after it ([3.7b](#37b-the-checks-child-starts-during-the-resources-phase-on-a-warm-store)).

**Where the store is shared, within and across invocations.** The selector is read from the
environment. Every phase but `checks` runs in the process that read it — phases used to be child
processes inheriting it across a `spawnSync`, which reached the same place by a longer route — and
the `checks` child inherits the orchestrator's environment, so no `vat validate` phase can see a
different selection from the one its orchestrator did.

That sharing has a within-verb instance. `vat build`'s two phases, `skills build` and
`claude plugin build`, both populate the same root, so phase 2 reads the extent phase 1 wrote. Measured on `packages/vat-development-agents` with `VAT_CRAWL_TIMING`: with a cold store, phase 1
files `builtin:filesystem` 39.2 ms and `projection-store:write` 10.1 ms; phase 2 files neither, and
its `resource-registry:enumerate` reads 3.6 ms against phase 1's 66.6 ms. It did NOT need the closure
to emit reasons, which an earlier reading expected: the packaging lanes consume
`resource_realizations` and let `walkLinkGraph` keep running on top of the registry, so the base
extent alone answers them. The cross-INVOCATION win is unchanged and independent: `vat validate` and
`vat verify` spawn a byte-identical `resources validate` child, so the second hits the store.

No packaging enumeration is on the walk: `vat claude plugin build`'s per-skill post-build validation
and `vat skills build` both take their registries from the run's `RunSkillRegistries`
(`validateSkillForPackaging` requires `shared`, and `packageSkill` requires `registries`).

⚠️ `VAT_PROJECTION_STORE=sqlite` is redundant with the default now, and is kept because every
measurement arm, CI job and adopter script written while the store was opt-in spells it. It is not a
shim for a renamed thing — it is the one backend's own name. An unrecognised value (`duckdb`, say)
leaves the store selected rather than refusing: there is one backend, so a refusal has no
alternative to offer. The day a second exists is the day that variable becomes an enumeration.

### 3.7a ✅ Where the caches live, and persisting them between CI runs

One resolver, `vatCacheRoot()` in `packages/utils/src/io/fs/cache-root.ts`, names the **persistable
cache root**: `VAT_CACHE_DIR` when set and non-empty (a relative value resolves against the current
directory), else `<normalizedTmpdir()>/.vat-cache`. It holds exactly the parse cache and the
projection store, both under the release namespace:

```text
<root>/CACHEDIR.TAG
<root>/<namespace>/parse/<shard>/<key>.json
<root>/<namespace>/projection-<shapeDigest>/projection.db
```

The external-link result caches (`external-links.json`, `auth-<osUser>/external-links.json`) live
at `vatLinkCacheDirectory()`, `<tmpdir>/.vat-link-cache`, and never under the root: they are
verdicts about the network at a moment and about what one OS user may see, so a CI cache that
carried them would replay stale or another user's answers. `vat cache clear` removes both
locations.

**A foreign cache must miss, never fail.** Every tier sits under the version namespace, so another
VAT version never reads it (builds of one version share it by decision; see `cache-namespace.ts`). Within a build, each tier has its own key: the parse cache and the
store's blob tier are keyed by file content and hit on any machine holding the same bytes; the
store's extent is keyed by the scanned root's identity and path, so it misses when the checkout
moves or line endings change the bytes. That is by design (line endings are not semantic), and a
miss is a cold scan, never a wrong answer. The store itself is held to the same rule, below.

**Trouble with the store slows a run and never fails it.** The first time the store fails (it is
locked past its 5 s busy timeout, damaged, read-only, or the disk is full), the run says so once on
stderr, naming the path, SQLite's error and what the operator can do, and goes on without it: every read misses and
every write does nothing, so the answer and the exit code are a healthy run's. Files keep the content keys the run started with, so the `blob` column matches a healthy run with the
store on (a git object name), not a store-off run's (a checksum of the bytes). Every use of the
store goes through one wrapper (`forgivingStore` in
[`forgiving-store.ts`](../../packages/cli/src/utils/forgiving-store.ts)), put on where the store is
opened (`openCacheWith` in [`projection-store.ts`](../../packages/cli/src/utils/projection-store.ts)).
`resources query` and `resources check` keep their row sets in a file, so they put them in a private
one instead, computing them again if need be, before any of the caller's SQL has run (or in hand, up to
64 MiB, when that file fails too)
([the projection's design](./resource-projection.md), "A store that cannot keep the run's row sets"). `vat validate` can say it
twice: its checks run in a process of their own.

- **What counts as the store failing** is decided by `storeFaultOf`
  ([`store-faults.ts`](../../packages/projection-sqlite/src/store-faults.ts)): any SQLite error a store
  call raises, a stored row that does not decode, and a refusal by the file system. Any other error is
  a defect in VAT and surfaces. An error in the caller's own SQL comes from the run database, never
  from the store, and is reported as theirs.
- **A broken statement of VAT's own is also a SQLite error**, and would ship as a cache that is lost on
  every run. So under VAT's own tests (`TEST_USER_STATE_UNDER`) the wrapper throws the failure on,
  unless the test says it planted one (`VAT_TEST_STORE_FAULT_MS`).
- **`projection.db.lock` is the one authority on who has the store open**
  ([`store-file.ts`](../../packages/projection-sqlite/src/store-file.ts)). Every connection holds it
  shared from before it opens the store until after it has closed it. It is an empty database that only
  SQLite's locks are taken on, so a killed run leaves nothing held.
- **A run that meets damage deletes nothing.** While it still holds the lock it leaves
  `projection.db.damaged` beside the store, for a corrupt file, a row that does not decode, and an error
  that a damaged file and a wrong statement both raise (a missing table, a broken constraint). SQLite
  calling a store read-only is such an error too, when the file system lets this user write its
  directory, its file and any `-wal` and `-shm`. Damage first
  met by the close's checkpoint is marked as well. The marker holds the kind of failure and its message.
  A call SQLite says was made wrongly (`SQLITE_MISUSE`, `SQLITE_RANGE`) can only be VAT's own: it leaves
  no marker, and the notice says so.
- **A marked store is settled in one place, at open.** An open that finds the marker, or finds the
  damage itself and marks it, takes the lock alone and looks for the marker again (another run may have
  settled it while it waited). When the failure may have been VAT's own, it first checks the file: it
  opens it as any run does, runs `integrity_check`, and rolls back a trial write. A check the machine cuts short
  (permissions, a full disk, another connection's lock) decides nothing: the store and its marker stay. A sound store is kept,
  only the marker goes, and the notice asks for VAT's defect to be reported: without this check one such
  defect would empty a store that every project shares, on every run. Any other marked store is deleted
  with its `-wal` and `-shm`, and the marker last. A run killed anywhere in between leaves the marker, so
  the next open starts over. When another run holds the lock, or the system refuses the delete, the run
  goes without the store and says so. A marker that cannot be written is only a miss: the damage is met
  again. A lock, a read-only store and a full disk never delete anything.
- **A lock file that cannot be used is its own fault** (garbage in it, or read-only when a store has to
  be checked or replaced). The notice names `projection.db.lock` and how to put it right. VAT does not repair it: replacing it would let two runs each hold a lock of their own.
- **Opening a store that is already set up writes nothing**, so it waits for no other run's write.

Damage SQLite and the decoder cannot see is outside all of this
([known defects](../contributing/known-defects.md#changed-bytes-that-still-read-as-valid-give-a-wrong-answer-or-fail-every-run)).

**Close checkpoints the WAL.** `FactStore.close()` runs `PRAGMA wal_checkpoint(TRUNCATE)` with
`busy_timeout = 0` before closing, so a cache saved right after a run is one self-contained
`projection.db` rather than a database plus a WAL a reader must replay. Best-effort: a checkpoint
another connection blocks is skipped (SQLite checkpoints again when the last connection closes),
and `store-damage.integration.test.ts` holds that a reader mid-snapshot leaves the database passing
`integrity_check`. Only contention (`SQLITE_BUSY`, `SQLITE_LOCKED`) is skipped; any other
checkpoint failure surfaces after the connection is closed.

**The guard on every cache delete.** With an operator-chosen root, the old "the directory is named
`.vat-cache`" check could no longer stand between `rm -rf` and a user's directory. VAT writes a
[`CACHEDIR.TAG`](https://bford.info/cachedir/) — the standard signature plus a VAT line — into a
root it creates or finds empty, and only then, so `VAT_CACHE_DIR` must name a directory used only
by VAT. `recogniseVatCacheRoot()` accepts a root carrying VAT's tag, or the default location (older
releases left it untagged) when that is a real directory, not a symbolic link, owned on POSIX by
the current user, and spelled exactly: on a shared `/tmp` anyone can create `.vat-cache`, and a
link planted there must not lend its target the default location's standing. It always refuses the
filesystem root, the home directory, the temp directory itself and any directory containing the
current directory (those comparisons fold case, which only ever refuses more). `vat cache clear` and `vat cache prune` both stand behind it
(`recognisedCacheRoot()` in `packages/cli/src/commands/cache/cache-measure.ts`) and refuse
`USAGE_INVALID` with nothing deleted.

**`vat cache prune`** removes only entries VAT recognises as its own: at the root, every namespace
but this version's (`isVatCacheRootEntryName`: older and newer releases alike, prereleases
included; every checkout and install of one version shares its namespace) and what older releases kept there
(the link-cache files and the root-level `parse/` directory); inside this build's namespace, every
projection store but this shape's (`projectionStoreDirectoryName()`, the one owner of that name,
which the store also uses). The lab does not import it: it judges another build's namespace, so it
reads the `projection-` layout itself, as it asks the build only for its parse directory. An entry
it does not recognise is never touched, and an entry holding a store a running VAT has open
(`isStoreInUse`, which asks for `projection.db.lock` alone and waits for nothing; for a store with no
lock file, an older release's, it asks the database itself; any answer that is not clearly free, a
lock file or such a database that cannot be read included, counts as in use, so `vat cache clear` is
what removes that one) is left and
listed under `inUse`; the answer is point-in-time, so a store opened during the delete itself is not
caught. `--dry-run` reports the same removal without deleting. Run it before a CI cache is saved, so
the saved cache does not grow with every release.

### 3.7b The checks child starts during the resources phase on a warm store

Rule 4 holds either way: the checks child is a separate process and holds the rule within itself.
What changes is when it starts. `vat validate` runs resources, then the supervised checks child,
then skills. The child takes no data from the parent, so on a warm store, once every member of the
home population has been admitted from the store, the child starts during the resources phase and
its stderr is held in a file until the checks phase's turn. Its report has a pipe of its own, and
whatever else reaches its stdout is held in the parent's memory beside that file. At the turn the
parent prints the banner, copies the held stderr from offset 0 and then the held stdout, follows both
while the child runs, and makes one final read after the child ends. A run that ends without that
turn shows neither. The run's stdout, stderr, phase order and exit code are the same as
a sequential run, apart from the exceptions listed below.

**The gate.** All of these must hold, checked in this order; any other outcome spawns at the checks
turn exactly as before:

- (a) `--debug` is off (the child's first `--debug` line describes its stderr, a file instead of a
  terminal or pipe);
- (b) `os.availableParallelism()` is at least 2;
- (c) the home population's settlement (the one `homeKey([])` names) resolved as a store `hit`;
- (d) the store's facts may be admitted under the current parse limits (`hydratesUnder`);
- (e) every member is admitted from the store, by admission's own predicates: under the parser kind
  the registry routes it to, `storedComputeBy` finds no reason to compute it. It is route-only:
  `storedRoute` on the member's realization, then, when that route reads the tier, the kind the one
  fact reader would return for the key (`BlobFactsReader.answer`: the same row checks as a
  rebuild, with the frontmatter value decoded and dropped), read by the same rule `readRoute`
  applies. No member's facts are built or kept, so the gate adds nothing to the parent's live
  memory. The rows its predicates check are counted `checks.gate.rows.read`, summed per member (a
  content key several members share is counted once for each), and in no other counter. The tier
  itself is read once per run through the population's shared memo, which admission reads too, so
  every other work counter is the same overlapped and sequential, with one
  exception: the gate asks every member of the home population, admission only the members the
  crawl reaches. When no crawled member routes to a tier read but some home member does, the
  overlapped run counts one `store.reads.blob` and that read's `store.rows.decoded.persistent`
  that a sequential run does not. That needs a crawl that reaches no keyed member, so it is left
  as is. A member that would be computed turns overlap off.

Cold runs, `--debug`, one core and any declined or rejected condition stay sequential. Condition (e)
is why the parent writes neither the store nor the shared parse cache after the spawn: it computes
nothing, so the child is the only possible writer. One path remains: a member the gate admitted
whose file is unreadable by the time admission probes it is computed after the spawn, and its
parse-cache write is a second writer beside the child (an atomic rename, so neither reads a torn
entry; the store is not written). A cold run is excluded because both processes
would derive and write under the store's 5 s busy timeout.

**Stderr.** A sequential spawn inherits the parent's stderr, as always. An overlapped spawn writes
to `stderr.log` (mode 0600) in the progress directory. One supervision scope (the guard, the
directory and the file) opens before the progress directory is minted, ahead of the gate's last
`isArmed` check, and closes after the turn's final read. When that check answers false (the turn
disarmed the gate during the mint) or throws, the scope closes and nothing is spawned. The two
remedy texts that say the child's stderr "was inherited" stay word for word: in both modes the child's
stderr is above the report when the parent writes it. In overlapped mode the 2 s grace a held
stdout gets after the child exits starts at the later of the exit and the turn.

**Where an overlapped run differs from a sequential one:**

- If the parent dies running none of its code (SIGKILL, an out-of-memory kill), a POSIX child reads
  end-of-file on its stdin and writes its one supervisor-gone line. Overlapped, that line goes to
  `stderr.log` in the progress directory the dead parent leaves behind, not to the terminal. On
  Windows the job object ends the child with the parent in both modes, before it writes that line or
  after: the parent's handles close in no promised order.
- What reached the child's stdout before the turn is shown after the stderr held then, whichever was
  written first.
- Bytes a grandchild writes to the held stderr after the turn's final read are not shown. On
  Windows, a grandchild that inherited the child's stderr and still holds `stderr.log` when the
  scope closes can leave the progress directory behind with a leftover line: after the turn's
  final read, or after a run refusal that ended the run once the child had spawned.
- A disarm that lands while the overlapped spawn is minting its progress directory tears that
  directory down before the run goes sequential. If the OS will not remove it, the run prints the
  leftover-directory line, which a sequential run never prints.
- On Windows, a direct `node` invocation interrupted during an overlapped resources phase exits 2
  instead of STATUS_CONTROL_C_EXIT. On POSIX the signal is re-raised and the run dies of SIGINT, as
  before.
- The guard is installed during the resources phase, whose loop runs synchronous SQLite, so an
  interrupt lands late by the longest synchronous stretch.
- If copying the held stderr at the turn fails, the run ends incomplete. This arm exists only when
  overlapped.

**The OOM window.** Before this, no child existed during the resources phase. Now a parent killed by
the kernel during an overlapped resources phase leaves a running child with no watchdog. On POSIX it
ends itself on end-of-file: at once during its population, after the last check returns during its
checks. The same window already existed from the turn onward; it opens earlier.

**Risks.**

- Memory: overlapped, the child's peak can coincide with the parent's resources-phase peak, so the
  combined resident set at one instant can approach the sum of the two per-process peaks. On a
  memory-capped runner that is an out-of-memory risk. Sequentially the child peaks while the parent
  sits at its post-resources size. Uncapped, the overlapped parent's own peak resident set is also
  higher than a sequential one's: a sequential parent idles at the checks turn waiting for its child,
  and V8 runs a major collection then, but an overlapped parent never idles there. That difference
  is collection timing, not demand. On the adopter, warm store, overlapped, 5 runs each with
  `NODE_OPTIONS=--max-old-space-size` set to the sequential base parent's peak (MiB): Node 24,
  cap 850, parent peak 811-836 MiB against 1195-1196 uncapped and 848-850 for base, wall
  5.19-5.23 s against 5.09-5.26 uncapped; Node 26, cap 783, parent peak 715-797 MiB against
  918-1056 uncapped and 759-783 for base, wall 5.36-5.96 s against 5.33-5.93 uncapped. No run ran
  out of memory, and stdout was byte-identical across capped, uncapped and base runs once timing
  fields were removed. Judge the parent's memory under such a cap, not by its uncapped peak.
- `os.availableParallelism()` honours CPU affinity and a cgroup quota, not CPU shares. A container
  limited by shares alone overlaps on less CPU than it sees. On a 2-core runner the parse pool and
  the child share two cores.

**The mode is observable.** When `VAT_VALIDATE_DEBUG_FACTS` names a directory, a `vat validate` run
with a checks phase writes a dump there at exit: `checksOverlapped` (0 or 1), `gateDeclinedBy` (the first failing condition,
and for (e) the first member and its route; for a rejected judgment, the error),
`childStderrBytesAtTurn`, `parentStoreWritesUntilChildExit` and
`parentParseCacheWritesUntilChildExit`. These are a mode and post-spawn facts, not work counters.
The store write count is 0 in every overlapped run; the parse-cache write count is 0 unless a
member became unreadable after the gate admitted it, and then it counts that member's write. The lab's `perf` facet reads the dump (see
`packages/lab/README.md`).

### 3.8 ✅ Every parse is bounded — one route, in a worker, under limits

Both crawl lanes reach the parser through one `ParseDispatcher`, and every cache miss is parsed in a
worker thread of the parse pool (`parse-pool.ts`). There is no in-process route: `VAT_PARSE_POOL=0`
and the below-threshold main-thread parse are gone, because a parse on the run's own thread cannot be
stopped ([Fact Extractors](./fact-extractors.md) I8). The pool runs one job at a time until the run
has missed the cache `VAT_PARSE_POOL_MIN_MISSES` times. From then on, at every document, its width is
raised to what the documents left would pay for, priced from what this run's own recent parses and its
own threads' loads took, by the worker's clock (`parse-pool-width.ts`). It never narrows, and never
passes the pool's size: four, the cores less one, or what the memory bound allows, whichever is least.
`VAT_PARSE_POOL_SIZE` names a width instead. The width decides only how many parses run at once: rows,
their order and findings are the same at any width, except where a wall-clock limit is reached, and
more threads sharing the processor can reach one. There are two, both below. A document that parses in
close to `timeMs` can be refused. A parser slow to load can be stopped at `loadMs`: that refuses no
document, but three such stops in a row end the run as a broken install.

Each job runs under `ParseLimits` (`parse-limits.ts`): wall clock (`timeMs`, from the moment the
job's parser has loaded; a cold worker's load runs on a clock of its own, `loadMs`, `JobClock`), heap (`heapMb`), stack depth (`stackMb`), output rows and bytes
(`outputRows`, `outputBytes`, checked in the worker before anything is cached) and input size
(`inputBytes`: one comparison, `inputBytesBreach`, in one unit — the bytes the content came
from. A file is refused by its size before it is read (`readContentWithKey`; a lane parsing for
a route reads through `readContentForParse`, under its dispatcher's cap), and the read hands on a
`MeasuredContent` carrying that size, so nothing downstream re-measures it; content never read is
measured as its UTF-8 bytes (`keyContent`), and a ZIP entry by its declared size
(`parseInputRefusal`). `ParseDispatcher.parse` refuses in-memory content before the cache is
consulted, and `parseFrontmatter` refuses the whole content before it cuts out the block, so no
lane parses part of an oversize document. A cache hit is held to the dispatcher's own output caps.)
Time and heap breaches kill and replace the worker; stack and output breaches are reported by it, and after a
stack breach it is then ended and replaced, because its parser may keep what the overflow left. Either way the job rejects with `ParseLimitError`. A projection realization refused at the input cap
is `contentState: 'oversize'` with no blob, reported as `RESOURCE_PARSE_LIMIT_EXCEEDED` like the
registry lane's refusal of the same file. The projection lane refuses that one blob
(`BLOB_PARSE_LIMIT_EXCEEDED`, a per-run code `storableBlobFacts` never stores); the registry lane
reports `RESOURCE_PARSE_LIMIT_EXCEEDED` and admits every other file. A worker that dies holding a
job — it exits, or an uncaught error kills it — rejects with `ParseWorkerDiedError`, handled the same
way (`BLOB_PARSE_WORKER_DIED`, `RESOURCE_PARSE_WORKER_DIED`): nothing says the bytes caused it, so it
is never a stored `BLOB_PARSE_FAILED`. Nothing about a breach or a death persists (I6): no cache
entry, no stored condition, so the next run parses the file again.

Frontmatter YAML is decoded in the worker too, and only there: the worker sends the decoded mapping
back in a flat tagged encoding (`frontmatter-codec.ts`) that the parse cache stores beside the raw
source, so neither a worker answer nor a cache hit decodes YAML on the main thread. `vat rag index`
parses nothing: it chunks by the facts the registry derived on this route and reads only the text.

⚠️ A process-wide `--max-old-space-size` (in `NODE_OPTIONS` or `execArgv`) overrides a worker's
`resourceLimits`, so the heap ceiling is also enforced by sampling the worker's heap every 50 ms.
The defaults, how they were measured and the headroom rule are in
[Fact Extractors — Parse Limits](./fact-extractors-limits.md).

## 4. Symlinks

Detection is free in the git lane: `git ls-files -s` (and the write-tree manifest built from it)
already carries the file mode alongside path and blob SHA in the same call — mode `120000` names a
symlink, no extra `lstat` needed.

Handling has converged toward resolving **within the same snapshot**, rather than treating a
symlink's own blob (which git stores as the link-target *string*, not the resolved file — a
documented collision source, see §5) as meaningful on its own: if the symlink's target path lands
inside the same tree snapshot, look the target up in that already-fetched manifest and use *its* blob
SHA. That sidesteps the original collision — two symlinks sharing identical target text but resolving
to different real locations — because resolution now depends on the symlink's own location within the
tree, not the literal string alone. If the target lands outside the snapshot (outside the repository,
or gitignored), that's not a special symlink case anymore, it's the non-git lane's problem: the
target's bytes have no git-tracked home to be looked up in.

🔷 **Proposed; not fully specified.** Remaining open fallbacks: multi-hop symlink chains, and the exact
non-git-lane handoff for an out-of-tree target. (A dangling target is already `RESOURCE_UNREADABLE`,
handled independently of this design.)

**Three shipped behaviours today, and the design above collapses all three.** Nothing in this
section is built yet, so an author asking "does VAT see my symlink?" gets a different answer per
lane:

| lane | committed symlink | pinned by |
|---|---|---|
| `crawlDirectory`, git branch (`git ls-files`) | enumerated as a path | `enumeration-symlink-divergence.integration.test.ts` |
| `crawlDirectory`, manual walk (`followSymlinks` default off) | skipped | same test — this is the documented divergence |
| projection population (§3.4, `FilesystemExtentContributor`) | skipped, in a git tree too | §3.4's measured probe |

The third row is the one that matters for the §3.4 product call: it makes the *git* lane behave like
the *non-git* one, which for an out-of-tree target loses bytes nothing else enumerates.

## 5. What's shared, what's not

Two layers, deliberately kept apart:

- **The object-level content cache** (✅ shipped, stage 2) — given bytes, produce parsed facts once,
  keyed by a hash of the bytes actually handed to the parser. This layer is lane-agnostic by
  construction: it has never cared whether the bytes came from a git blob, a SharePoint download, or a
  loose file on disk, only that the same bytes produce the same key.
- **Change detection — "did anything happen since last time"** — lane-specific, because the mechanism
  differs: the git lane can ask git for a cheap, correct, deterministic answer (§3.1); the non-git lane
  cannot, and either crawls fresh every time (ad hoc) or maintains its own persisted manifest
  (anchored, proposed).

This split is why the blob-SHA memo (mapping a git blob SHA to a content key, so a re-seen blob skips
even the read) is layered **on top of**, not **instead of**, the existing hash-on-read mechanism — a
lane-specific shortcut into a lane-agnostic cache. The cache itself doesn't change shape to accommodate
it. See [Resource Projection §4](./resource-projection.md) for the corresponding split on the output
side (tree-shape caching vs. the blob-keyed tables).

**Amended by [Content Keying and Git: Decision](./content-keying-and-git.md#decision-content-identity-is-per-source).**
The cache stays lane-agnostic in shape, but its key is per source: in a run git keyed (the
projection store on), each snapshot member is keyed by its git blob object id and read from git's
object store, any other file by VAT's content key over its disk bytes, and the two need not agree for
identical bytes. Each file is keyed at most once per run and read from disk at most once, shared by
every lane; a snapshot member may be read again from git. Caches are per machine kind.

## 6. Follow-up work this document surfaces

- **Benchmark the git-lane batch-read advantage on Windows.** The packfile/small-file reasoning in
  §3.1 is mechanistically sound but unmeasured on the platform it matters most for.
- **Build the blob-SHA memo and manifest-diff logic**, VAT-side, using `@vibe-validate/git`'s
  `getGitTreeHash()` as the underlying primitive. **Half-built** — read this bullet's ⚠️ correction
  below before extending it, then note precisely where the line now falls:

  **Superseded in part by
  [Content Keying and Git: Decision](./content-keying-and-git.md#decision-content-identity-is-per-source).**
  The objections below that rest on normalization (clean/smudge filters, `working-tree-encoding`,
  `eol`) no longer bind: those cases are outside what VAT supports, and a git-held file's blob OID
  is its content identity. The git-OID path is built for snapshot members
  ([Content Keying and Git: Decision](./content-keying-and-git.md#decision-content-identity-is-per-source),
  rule 2); incremental repopulation of the extent is not. The objections that do not rest on
  normalization are met: a tracked file modified since the index is keyed by the dirty-corrected
  snapshot's OID for its edit, mode `120000` entries are not members, and a member's bytes are read
  from the object store by its OID, so a key is never bound to bytes read at a different moment. The
  measurements are kept.

  ⛔ The *within-run* half was built and removed. A cross-path `(blob OID, parserKind)` hint let a
  second path holding the same OID skip its read, but an OID names *cleaned* content, so under a
  per-path clean/smudge filter or `working-tree-encoding` it filed the second path under the first
  path's key with the first path's text ([Content Keying and Git §6.3](./content-keying-and-git.md)).
  The hint stays removed: a member is keyed by its own entry's OID and its bytes are that object's.

  🔷 The *cross-run* half: a persisted `(blobSha, parserKind) → contentKey` memo is not needed, since
  a member's key is its OID, taken from the snapshot with no memo and no read. The
  snapshot-to-snapshot manifest diff remains unbuilt.

  Measured 2026-08-16 on an adopter working tree (8,496 tracked paths, macOS, warm), which sizes the
  prize against the `filesystem` extent this would accelerate (`builtin:filesystem`, 1,537 ms warm /
  2,948 ms cold on that tree):

  | step | cost | yield |
  |---|---|---|
  | `cp .git/index` + `git add --all` via `GIT_INDEX_FILE` | 100 ms cold, 70 ms warm | dirty + untracked hashed |
  | `git ls-files -s` against the temp index | **10 ms** | 8,496 paths **with real content OIDs** |
  | `git write-tree` | 30 ms | deterministic snapshot key |
  | **total** | **~140 ms** | replaces enumeration *and* the SHA-256 read |

  So the enumerate-and-key half is ~10× cheaper via git, and the content key arrives already
  computed — which is also the join key the memo above would use. `git add --all` re-hashes only
  what the index's stat cache shows as changed, so a clean tree reads nothing. Two costs worth
  naming: it writes loose blob objects into the target repo's `.git/objects` (not a pure read), and
  git OIDs are SHA-1 over git's `blob <len>\0` preimage against VAT's `<parserKind>.sha256.<hex>`,
  so adopting them is a key-kind change (the key text reserves `git-sha1` and `git-sha256` for it;
  keys of two kinds are never comparable) to be compared as sorted multisets, not a swap.

  **⚠️ Correction — "replaces the SHA-256 read" is warm-only and bounded. Read `content-key.ts`
  before building this.** That module's docstring ("Why there is no git rung here") already
  considered and rejected a git OID as the content key, on three grounds: the *index* SHA is stale
  for a dirty file (the temp-index snapshot above fixes this one, and only this one); git stores a
  symlink as a blob holding the link **target string**, so two symlinks with the same relative
  target but different resolutions share an OID while VAT follows them and the parser reads
  through; and a key derived at enumeration and used to file a parse performed later binds the old
  key to new bytes. Its rule now: **a git OID must never be the key, and may not stand in for a
  read** — one OID can name two working-tree byte strings. That rule is superseded for members: a
  member's bytes are read from the object its OID names, never from the working tree, so the OID and
  the bytes cannot disagree, and symlinks are not members.

  So the `(blobSha, parserKind) → contentKey` memo proposed above is not permitted as stated. Even
  where the OID-to-bytes mapping were shown one-to-one, three further conditions the table above
  does not state would apply:

  - **The saving is warm-only.** A cold memo misses on every path and hashes on read anyway.
    "Replaces enumeration *and* the SHA-256 read" is a warm-cache claim written as an unconditional
    one.
  - **Mode `120000` entries must be excluded from the memo**, or the symlink defect lands. §3.3's
    table already supplies the mode for free, so this is cheap — but it is not automatic.
  - **Once a row's key came from the memo, those bytes must not be re-read from disk in the same
    run**, or the stale-binding defect lands by a different route.

  **A harder bound the table misses entirely:** `ParseResult` carries *required* `content` and
  `sizeBytes`, and `parse-cache.ts`'s `rehydrate()` fills both from the fresh read, deliberately
  never from the stored entry (`sizeBytes` is a raw byte count that the decoded string cannot
  recover). **So a parse-cache hit still reads the file.** The read is skippable only for a path
  that is keyed and *never parsed*. Measured on the same adopter tree: **9,974 keyed paths against
  1,378 resource files**, so ~8,600 (86%) are keyed-only and could skip the read while ~1,374 must
  be read regardless. That puts the git lane's syscall prize at ≈ 1,998 `readdir` + ~8,600 keying
  reads ≈ **15% of that command's filesystem calls** — real, and worth building, but neither a
  drop-in nor the largest remaining term.

- ✅ **Source the gitignored remainder without a full crawl** (see §2). The tree snapshot excludes
  ignored paths, so the projection's `filesystem` extent still needs them. `git ls-files --others
  --ignored --exclude-standard` costs 1.19 s and returns 533,557 paths on that tree — worse than the
  crawl. Adding `--directory` collapses each wholly-ignored directory to a single entry: **369
  entries in 60 ms**, which is a prune list rather than a file list, and lets a caller descend only
  into the ignored territory a lens actually wants (`dist/`) while skipping `.turbo/cache`
  (418,518 of those paths) by name without ever entering it.

  Built as `gitLsOthers()` (`packages/utils/src/io/git/git-utils.ts`) and consumed by `GitCrawlSource`
  (§3.3). ⚠️ **What shipped descends into every ignored directory the prune list names**, because the
  extent's contract is to report `gitignored: true` rows and dropping them would delete the
  capability. `NEVER_CRAWL_GLOBS` is applied to the *collapsed* entry, so a pruned directory is
  skipped by name and never entered — that is where the saving is today. "Descend only where a lens
  asks" is a further, unbuilt step, and it is a population change rather than a re-sourcing.
- ✅ **Decide the resources-vs-skills untracked-file inconsistency** (§2). Decided and declared at
  §2.1: the population is `tracked ∪ (untracked ∧ ¬ignored)` for every scanning lane, and
  `ResourceRegistry.crawl` passes `includeUntracked: true` so the default walk carries it — the
  projection lane (§3.4) is no longer the only route to that population. What remains is the separate
  product call on the projection lane's own default, which now turns only on the symlink loss and the
  cost, and the three scope bounds §2.1 does not claim (packaging, non-git, build output), open in
  the [Command Population Matrix](./command-population-matrix.md) §8.
- **Design the anchored non-git manifest** (§3.2). Nothing exists yet; SharePoint/OneDrive/iCloud
  connectors are explicitly in scope for this design, unbuilt.
- **Finish symlink-handling fallbacks** (§4): multi-hop chains, the precise non-git-lane handoff.

## 7. Depending on `@vibe-validate/git`

VAT can add a genuine **runtime** dependency on `@vibe-validate/git` (already published, `0.19.6` on
npm) without creating a circular dependency — but the reasoning is specific enough to spell out rather
than take on faith:

- VAT's existing relationship with `vibe-validate` (`@vibe-validate/cli` and `vibe-validate` in this
  repo's root `package.json`, `@vibe-validate/config` and `@vibe-validate/core` in the private
  `dev-tools`) is **dev-time only** — used to orchestrate the gate, locally and in CI, never shipped as a dependency of any published VAT package.
- The **umbrella** `vibe-validate` package has a genuine **runtime** dependency back on
  `vibe-agent-toolkit` (in the vibe-validate repository, `packages/vibe-validate/package.json` → `dependencies.vibe-agent-toolkit` — a different repo, not a path in this one).
  Depending on that umbrella package from VAT at runtime would be a real cycle.
- `@vibe-validate/git` specifically does not have that problem: its own dependencies are
  `@vibe-validate/utils` and `yaml` only (confirmed via both its source `package.json` and
  `npm view @vibe-validate/git dependencies`) — no path back to VAT at all, dev or runtime.

So the dependency chain is a straight line with no way back: VAT → `@vibe-validate/git` →
`@vibe-validate/utils` (+ `yaml`). One honest cost worth naming, not a blocker: `@vibe-validate/git`
also ships branch-sync-checker and post-merge-cleanup utilities VAT has no use for — a minor footprint
cost for a CLI dependency, not a browser bundle.

## Related

- [Resource Projection](./resource-projection.md) — the output side: the shipped parse-cache output
  shape, the proposed blob-keyed and path-dependent schema targeted for stage 3, and tree-shape
  caching.
- [Content Keying and Git](./content-keying-and-git.md) — the keying side: why a git blob OID and
  VAT's `contentKey` hash different preimages, the `git cat-file --filters` framing trap, why the git
  crawl lane needs no file read at all, and (§9) how to reproduce every measurement it states.
- **The design journey behind this document is not preserved as a separate document, and no such
  document should be looked for.** The rejected approaches and the measurements were captured into
  the committed artefacts they constrain, and those are the authority: this file, [Content Keying and
  Git](./content-keying-and-git.md), [Resource Projection §5](./resource-projection.md), the
  docstrings in `packages/resources/src/content-key.ts` ("Why there is no git rung here") and
  `packages/resources/src/cache-namespace.ts` (why the namespace is the version alone; the rejected
  build fingerprint and its measurement are in Resource Projection §5), and `packages/cli/src/pipeline-oracles/README.md` for the oracles the
  enumeration and parse-fact measurements are taken with. A claim here that has lost its provenance
  is re-measured, not looked up.
