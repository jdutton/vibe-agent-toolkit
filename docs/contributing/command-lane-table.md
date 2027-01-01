# Command → enumeration lane

Which of VAT's commands read the filesystem to build a resource population, and through which
entry point. This exists to replace the standing claim *"~70 commands, 5 examined"* with a bounded
list, so any change to enumeration knows exactly whose behaviour it must preserve.

**Population: 61 commands** — 60 leaves plus `vat audit`, the only command group that is also
runnable in its own right (`vat audit [git-url-or-path]` alongside its `settings` subcommand).
The population is re-derived from the built CLI by the method at the end of this page; do not
correct the count by hand — re-run the recursion and replace the list.

**23 enumerate. 38 do not.**

## The enumeration entry points

Four declared lanes:

| Lane | Entry point | Defined in |
|---|---|---|
| `crawl` | `crawlDirectory` / `crawlDirectorySync` | `packages/utils/src/io/fs/file-crawler.ts` |
| `registry-md` | `RunSkillRegistries.packagingRegistry` (include `**/*.md`), a view of the run registry | `packages/agent-skills/src/validators/run-skill-registries.ts` |
| `registry-md-html` | `RunSkillRegistries.forRoot` (include md **+ html**), a view of the run registry | `packages/agent-skills/src/validators/run-skill-registries.ts` |
| `okf-bundle-walk` | `discoverOkfBundle` — bare recursive `readdir` | `packages/resources/src/okf/discovery.ts` |
**`okf-bundle-walk` is deliberate, and the reason generalises.** It does **not** route through
`crawlDirectory`, because both of that function's narrowings are correctness holes inside an OKF
bundle root: it answers from `git ls-files` by default, so an untracked concept document is
invisible (the `git-route-hides-untracked` trap), and `NEVER_CRAWL_GLOBS` drops whole subtrees on a
relevance judgement that has no standing there. OKF's conformance population is spec-defined and
**maximal** — every non-reserved `.md` beneath the root — so a walk that sees fewer files lets VAT
certify a bundle while a file it never opened breaks conformance. Any future population defined by
an external specification rather than by VAT's own relevance rules belongs here too, not in `crawl`.

That the two registry builders crawl *different include sets* and observably disagree is a known
defect, tracked separately; this table records which commands are exposed to it.

**Raw `readdir` populations that reach no lane** are recorded per row below as `raw-readdir` with
the function that owns them. They are populations in every sense that matters (a symlink or an
unreadable directory changes what the command sees) and they are un-modelled by every lane above.

### The projection lane sits across this taxonomy

A projection's `filesystem` extent enumerates through
`packages/resources/src/projection/crawl-source.ts › crawlSourceFor()`, which hands back one of two
sources, and neither is a clean fifth sink:

- `GitCrawlSource` is the one that normally runs, and it is a **hybrid**. It is not opted into:
  `› gitExtentSelected()` returns false only when `VAT_EXTENT_SOURCE` is exactly `filesystem` — an
  opt-**out** — or when no `.git` at or above the root has a readable `HEAD`, so the choice is a
  function of the ROOT as much as of the environment. Its primary enumerator is a git tree snapshot
  plus two `ls-files --others --directory` listings — the ignored side and the untracked side — and
  **that half is un-modelled here**, which under this default means the normal case is the
  un-modelled one. It reaches `crawl` only for territory git declines to describe:
  `› expandDirectory()` calls `crawlDirectory` once per submodule and once per collapsed **ignored**
  directory (guarded by `isDirectory` and by the entry not being a symlink). Untracked-but-not-ignored
  territory contributes the collapsed entry alone and takes no descent. So a repository with no
  submodule and no collapsed ignored directory reaches `crawl` **not at all** on this arm. It makes
  one filesystem call of its own outside every sink: `› collapsedShape()` `lstat`s each collapsed
  entry, because that listing carries no mode bits and a symlink's own path must not become a member;
  the same look gives a plain entry's row its shape and mtime.
  `vat resources query` and `check` add one more git read, also un-modelled: a statement naming
  `git_content` or a `tsconfig_*` relation takes the run's memoized tree snapshot
  (`projection/git-content.ts › gitContentListing`), and a run served its extent from the store adds
  `GitCrawlSource.assertListable()`, one more ignored-side `ls-files --others --directory` listing
  per root (counted as `git.listings`). Neither reads or stats a file.
- `FilesystemCrawlSource` runs outside a git working tree, on an unreadable git marker, or under
  the `VAT_EXTENT_SOURCE=filesystem` opt-out. It calls `crawlDirectory`, so that arm lands squarely
  in `crawl` — several hops and two packages from the command's own module.

Either way the command reports the enumerator that RAN, not the one the environment asked for. So a
projection row's `crawl` mark is true but partial: it names a sink the lane can reach, not the
enumerator doing the work. **Eight rows carry a projection**, each by default unless its escape hatch
is set: `vat resources scan`, `vat resources validate` and `vat rag index` through
`packages/cli/src/utils/resource-loader.ts › loadResourcesWithConfig()`; `vat skills validate`,
`vat skills build` and `vat claude plugin build` for their link registries through views of the
run registry that `› withRunContext()` opens (one population per run; there is no walk arm);
`vat inventory` on a plugin directory; and `vat claude context`, which has no walk arm at all. Four more inherit one: `vat build`, `vat validate` and
`vat verify` through the phases they run in process (and `vat validate` through its `checks`
child as well), and `vat skill test run` by re-entering `vat claude plugin build`.

A crawl given `dataClaims` (the data-schema claim decider, built from the collections declaring
`validation.dataSchema`) admits a claimed file through the same membership filter as an `include` match,
so a claimed data file is a member without a `resources.include` entry. `vat resources scan` and
`vat resources validate` pass the claims; the skills registries and `vat rag index` do not, so a claimed
file is not a member of theirs. A claim is asked of the file's path relative to the project root, never
the crawl base, so a crawl below the root claims what a whole-project crawl claims there; only a crawl
of the whole project with no subtree reports `DATA_SCHEMA_INERT`.

Every resources lane asks ONE question: membership (`vat resources scan`, `vat resources validate`,
the link-registry routes) and the query verbs (`vat resources query`, `vat resources check`) build
the same resource population — content keying and the blob stage included — under the same store
key, so whichever runs first writes the entry the others are served. The claude-context population
is a different question (*what does the harness load* rather than *what files are here*), built by
`vat claude context` and, on demand, by the claude-context lens: `vat resources query` or `check`
over a `claude_context_*` relation carries both populations in one process, and each reports its own
refused content through `populateAndReport`.
`docs/architecture/command-population-matrix.md` §2–§5 is the accounting for the projection lane and
those other routes — their selectors, extents and content stages; this table is deliberately not a
second copy of it, and records only which enumeration entry point a command's route reaches.

## Commands that enumerate

`vat validate`, `vat verify` and `vat build` are **orchestrators**: each phase is a whole vat
command run IN PROCESS through `runPhase`, so their lane is the union of the lanes of the phases they
run. The one exception is `vat validate`'s `checks` phase, which is `vat resources check`'s
supervised CHILD process — it populates in a process of its own, so only the cross-process store can
share work between it and the phases beside it.

| Command | Lane | Via |
|---|---|---|
| `vat audit [path]` | `crawl` + `registry-md-html` | `audit.ts` → `audit/scan-population.ts › enumerateAuditPopulation()` → `crawlDirectory` for the subject tree (git route with untracked files by default; the walk route under `--include-artifacts` or when the scan root is itself gitignored — `NEVER_CRAWL_GLOBS` applies on both); `RunSkillRegistries.forRoot` once per project root it finds for the link graph. Against a bare skills directory only the crawl runs |
| `vat build` | *runs* `skills build`, `claude plugin build` | `build.ts` → `runPhase` |
| `vat validate` | *runs* `resources validate`, `resources check` (as a supervised child process), `skills validate` | `validate.ts` → `runPhase` |
| `vat verify` | `crawl`, *plus runs* `resources validate`, `skills validate` | `verify.ts` → `runPhase` |
| `vat claude plugin build` | `crawl` + `registry-md` + `registry-md-html` | `claude/plugin/build.ts` |
| `vat skills build` | `crawl` + `registry-md` + `registry-md-html` | `skills/build.ts` |
| `vat skills package` | `crawl` + `registry-md` + `registry-md-html` | `skills/package.ts` |
| `vat skill test run` | `crawl` + `registry-md` + `registry-md-html` | `skill/test/run.ts` |
| `vat skills validate` | `crawl` + `registry-md-html` | `skills/validate-command.ts` |
| `vat skill review` | `crawl` + `registry-md-html` | `skill/review.ts` |
| `vat corpus scan` | `crawl` + `registry-md-html` (`?`) | `corpus/index.ts` (inline; see limits) |
| `vat okf validate` | `okf-bundle-walk` | `okf/validate.ts` → `discoverOkfBundle` |
| `vat resources check` | `crawl`, *in a spawned child* | `resources/check.ts` — one population, same lane as `resources query`; both reach it through `packages/cli/src/utils/projection-query.ts › withQueriedProjection()`. With a `--budget` (the default), the crawl happens in a CHILD process: the parent spawns `dist/bin.js resources check … --supervised-by <invoker>:<pid>:<progress log>` and enumerates nothing itself, so it can kill a run that stops making progress (a check's SQL is adopter-authored and a runaway statement cannot be interrupted in process). `--budget 0` keeps everything in one process. It spawns ITSELF, exactly once, and its lane is unchanged |
| `vat resources query` | `crawl`; *in a spawned child* under `--budget` | `resources/query.ts` — without `--budget` (the default; `--budget 0` is the same) one process crawls and runs the statement. With a positive `--budget` the parent loads `resources/query-supervision.ts`, spawns `dist/bin.js resources query … --supervised-by standalone:<pid>:<progress log> -- <sql> <root>` under `check`'s supervisor and enumerates nothing itself. One population, via `packages/resources/src/projection/resource-population.ts › buildResourceProjection()`. Same registry and same `DECLINE_IGNORED` parameter set as `resources scan`/`validate`, with content parsing ON. ⚠️ Its ROW SET is a strict superset of what `scan`/`validate` see: those post-filter directories, non-existent rows and gitignored rows out of the population, so `SELECT COUNT(*) FROM resource_realizations` counts directories a validate run never looks at |
| `vat resources scan` | `crawl` | `resources/scan.ts` |
| `vat resources validate` | `crawl` ×1 | `resources/validate.ts` — one crawl, for the resource population, via `loadResourcesWithConfig()`. It has no knowledge of the context budget: no check, no flag in either direction, and no other command carries one either — VAT ships no default-on context-budget check at all |
| `vat skills list` | `crawl`, or `raw-readdir` for an `npm:`/`.tgz` source | `skills/list.ts` — project and `--user` modes go through the discovery package's `scan` (`--user` via `utils/user-context-scanner.ts`, over `~/.claude/plugins` and `~/.claude/skills`); an `npm:`/`.tgz` source is `› scanSkillsDir()`, a one-level `readdirSync` of the extracted `dist/skills/` through `skills/source-resolvers.ts › readSourceDir()` |
| `vat rag index` | `crawl` | `rag/index-command.ts` |
| `vat claude context [paths...]` | `crawl` ×1 | `claude/context.ts` → `buildClaudeContextPopulation` → `› sharedEnumeration()` → `crawlSourceFor` → `GitCrawlSource` **by default**, or `FilesystemCrawlSource` → `crawlDirectory`. Two `populate()` passes, ONE crawl: both `FilesystemExtentContributor` registrations are handed the same enumeration |
| `vat inventory [path]` | `crawl`, **or** the projection's `filesystem` extent on a plugin directory (the default there) | `inventory.ts` → `routeInventory()`; the walk at `packages/claude-marketplace/src/inventory/extract-skill.ts › crawlSkillLinkRegistry()` → `crawlDirectory`; the projection at `inventory.ts › populationProviderFor()` → `buildInventoryPopulation` → `FilesystemExtentContributor` → `crawlSourceFor` → `crawlDirectory` or `GitCrawlSource`. Two extractors also `readdir` trees of their own (`extract-plugin.ts`, three sites; `extract-install.ts`) — `raw-readdir` |
| `vat claude marketplace validate` | `crawl` + `raw-readdir` | `claude/marketplace/validate.ts` — `readdirSync` over `plugins/` and each plugin's `skills/` (`› listPluginDirs`, the skill-entry loop), then the packaging validator's registry crawl per skill |
| `vat claude org skills install` | `raw-readdir` | `claude/org/skills.ts › collectFiles()` — recursively `readdirSync`s the skill directory (or the `dist/skills/` of a downloaded npm package, found through `› listNodeModulePackages()` / `› findSkillsDir()`) and **uploads those bytes**. Not `crawlDirectory`: an untracked file in the source directory ships. An ignored one refuses the upload (`› refusePrivateFiles()`), unless the whole directory is ignored |
| `vat claude org skills versions add` | `raw-readdir` | `claude/org/skills.ts` — the same `collectFiles()` walk and the same consequence as `install`; only the id is given rather than minted |

`vat claude context` **populates** twice, and that doubling is
structural rather than incidental: `ContributorRegistry` keys on `id` and partitions on `kind`
before any `contribute` runs, so `discoverImportRoots` must run once — under `CONTENT_PARSING_SKIP`,
with `'deferred'` content, reading no bytes — purely to name the `@`-import contributors the real
population then registers. It does **not** crawl twice: `sharedEnumeration()` performs one crawl and
both passes replay it, which is sound only because both ask the extent the same question — same
source, same `DECLINE_IGNORED` parameter set — differing solely in `contentDemand`, which decides
what a row SAYS rather than which paths exist. The real pass shares the resources lanes' store key,
so a stored resources population answers the root list and the discovery pass is skipped.
Documented at the head of `claude-context-population.ts`.

`vat inventory` carries both lanes because `routeInventory()` dispatches four subject shapes and
only one of them takes the projection. A marketplace root and `--user` fan out through
`extractClaudePluginInventory` to one `extractClaudeSkillInventory` per skill, supplying neither a
shared registry nor a shared population, so each skill's link walk builds its own registry through
`crawlSkillLinkRegistry()` — `crawlDirectory` — and a single `SKILL.md` reaches the same walk
directly. A plugin directory takes the projection unless `VAT_INVENTORY_CRAWL=walker` says otherwise,
and even there `populationProviderFor()` returns `undefined` when `findProjectRoot` finds no root,
and `membersFromPopulation()` returns `undefined` for a skill the population holds no extent for —
either fallback lands back on `crawlSkillLinkRegistry`. `crawl` is therefore the lane every shape can
reach and the projection is the extra one.

## Commands that do not enumerate

The 39 remaining. The bulk are Admin-API calls over HTTPS — `claude org *` is 27 commands, of which
25 appear here once `skills install` and `skills versions add` above are excluded — plus
process-level commands that read JSON layers or a manifest rather than crawling.

`ard emit` ·
`audit settings` ·
`cache`: `clear`, `prune` ·
`claude marketplace publish` ·
`claude org`: `api-keys list`, `api-keys update`, `code-analytics`, `cost`, `info`,
`invites create`, `invites delete`, `invites list`, `skills delete`, `skills list`,
`skills versions delete`, `skills versions list`, `usage`, `users get`, `users list`,
`users remove`, `users update`, `workspaces archive`, `workspaces create`, `workspaces get`,
`workspaces list`, `workspaces members add`, `workspaces members list`, `workspaces members remove`,
`workspaces members update` ·
`claude plugin`: `install`, `list`, `uninstall` ·
`doctor` ·
`rag`: `clear`, `query`, `stats` ·
`skill test configure` · `skills install`

Three of these are on the list on a technicality worth stating — "does not enumerate" here means
"reaches no lane named above", which is narrower than "builds no population":

- `vat cache clear` and `vat cache prune` build a raw `fs.readdir` population of the cache root at
  `packages/cli/src/commands/cache/cache-measure.ts › listedOrVanished()`, driven from `clear.ts › clearCacheDirectory()` and `prune.ts › pruneCacheRoot()`
  (it measures the tree its remove plan then takes).
- `vat claude plugin install` `readdirSync`s the source tree it copies (four sites in
  `claude/plugin/install.ts`), and its install hook lists npm's global `node_modules` for the link to
  its own package (`packages/claude-marketplace/src/install/npm-placement.ts`, `isAskedOfNpm()`).
- `vat ard emit` reads `vibe-agent-toolkit.config.yaml` plus the skill manifests that config already
  names, and never walks a tree to discover a population.
- The `claude org skills list` / `delete` / `versions list` / `versions delete` verbs are pure
  HTTPS: their handlers in `claude/org/skills.ts` reach neither `collectFiles()` nor any `readdir`.
  An earlier revision of this table marked them `crawl` by joining each leaf to its registrar file
  — the second rejected method below.

## How this is derived

**Population — from the built CLI, never from source.** `--help` is recursed on
`packages/cli/dist/bin.js`, and a node with no `Commands:` block is a leaf. A grep for
`new Command(` cannot define this population: it sees construction sites, not the reachable tree.
Two parsing details, because the recursion is re-run by hand and must land on the same number twice:
a `Commands:` block ends at the first blank line — read past it and the `addHelpText('after', …)`
prose on `audit`, `rag` and `cache` parses as phantom subcommands — and Commander's
built-in `help`, wherever a group prints it, is not a leaf.

```bash
walk() { local out; out=$(node packages/cli/dist/bin.js $1 --help 2>/dev/null)
  local subs; subs=$(echo "$out" | awk '/^Commands:/{f=1;next} f&&/^$/{exit} f&&/^  [a-z]/{print $1}' | sed 's/|.*//' | grep -v '^help$')
  if [ -z "$subs" ]; then echo "LEAF: vat $1"; else for s in $subs; do walk "$1 $s"; done; fi; }
walk ""
```

**Lanes — barrel-aware static analysis, cross-checked at runtime.** For each command, the module
implementing its handler is resolved (delegated `.action(handler)` → the handler's module; inline
`new Command('x'); …action(async () => {…})` → the registrar itself), then that module is checked
for reachability to the sinks. Then the sinks in `dist/` were patched to write a marker to stderr
and real invocations were run against real inputs, recording which sinks actually fired. Rows
corrected since that derivation cite the code site that decided them.

### Two methods that were tried and rejected — do not repeat them

1. **Naive module-level import reachability.** It reported `vat claude org cost` — an HTTPS call —
   as reaching all three sinks, and 45 of 98 command modules as reaching all three. Barrels are why:
   importing one helper from `utils` or `agent-skills` marks every sink in that package reachable.
   The graph was right; the question was wrong.
2. **Joining a leaf to its registrar file.** Wherever a group `index.ts` registers several leaves,
   each leaf inherits the union of its siblings' lanes — the
   four HTTPS-only `claude org skills` verbs read as `crawl`, while a runtime probe shows them
   reaching no sink.

### What the runtime cross-check caught that static analysis could not

`vat validate` was classified `NONE` and was not: it spawned `resources validate` and
`skills validate` as child processes then (its phases now run in process, and only `checks` is a
child — see "Commands that enumerate"). **No import edge exists to follow into a spawned child**, so
a static graph is structurally blind to it and always will be. The child inherited stderr, which is
the only reason the instrumented run saw it. Any future revision of this table must keep the
runtime leg.

## Declared limits

- **`vat corpus scan` is marked `?`.** Its action is inline in a group `index.ts`, so its lane is
  that file's, which is the union over its imports — this row may over-attribute. It is the only
  such row.
- **A runtime probe proves presence, never absence.** `vat audit` fired the `crawl` sink against a
  scratch directory holding two markdown files and no skill (its subject population), and
  the `registry-md-html` lane twice against this repo (measured before that lane became a run registry view). A `NONE` in this table means "no reachable sink under static analysis", corroborated by
  runtime where a credential-free invocation exists — not "proven never to enumerate".
- **The `claude org *` commands were not run** (they need `ANTHROPIC_ADMIN_API_KEY`). Their rows
  rest on static analysis plus the inline HTTPS bodies being directly readable.
- **Lanes are per command, not per invocation.** `vat audit` reaches the registry lane against a
  project root and only the crawl against a bare skills directory. The table is the upper bound.
- **The `vat inventory` row was read out of `routeInventory()` and the two providers it gates**, not
  produced by the method above: both of its routes leave the CLI package through a barrel import,
  which is exactly the edge rejected method 1's fix stopped attributing — its cure for barrel
  *over*-reporting has an under-reporting direction, and nothing in the derivation bounds it. No
  script for the static leg is committed, so which edge it declined to follow is not recoverable.
