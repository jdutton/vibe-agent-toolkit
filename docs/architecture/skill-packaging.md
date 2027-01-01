# Skill Packaging Shapes

VAT recognizes four skill/plugin packaging shapes. Each has a distinct directory layout, a distinct set of applicable validation codes, and (in the case of skill-claude-plugin) a distinct graduation path from a simpler shape.

## Shapes

### Standalone skill

A bare skill with no plugin packaging. Multi-AI-platform: the same `SKILL.md` works across Claude Code, Claude Chat, and any other runtime that understands the agent-skills contract.

```
my-skill/
└── SKILL.md
```

**Canonical location for Claude Code:** `~/.claude/skills/<name>/SKILL.md`.

Applicable validation: all skill-level codes (`SKILL_NAME_*`, `SKILL_DESCRIPTION_*`, `LINK_*`, capability observations, etc.). No plugin-level codes apply.

### Skill-claude-plugin

A skill that self-publishes as a Claude plugin by co-locating `.claude-plugin/plugin.json` at the same root as `SKILL.md`. The skill is authoritative; the plugin manifest is a Claude-specific distribution wrapper.

```
my-skill/
├── SKILL.md
└── .claude-plugin/
    └── plugin.json
```

**Graduation:** a standalone skill becomes a skill-claude-plugin by adding `.claude-plugin/plugin.json`. The skill itself remains platform-agnostic; the graduation adds Claude-specific packaging that makes the skill installable via `claude plugin install`.

Applicable validation: all skill-level codes (on the skill surface) PLUS all plugin-level codes (on the plugin surface), PLUS `SKILL_CLAUDE_PLUGIN_NAME_MISMATCH` when the two manifests declare different `name` values.

### Claude-plugin (canonical Anthropic layout)

A Claude plugin that packages one or more skills under a `skills/` subdirectory. This is the canonical Anthropic layout documented at [code.claude.com/docs/en/plugins-reference](https://code.claude.com/docs/en/plugins-reference).

```
my-plugin/
├── .claude-plugin/
│   └── plugin.json
├── skills/
│   ├── skill-a/
│   │   └── SKILL.md
│   └── skill-b/
│       └── SKILL.md
└── commands/           # optional
```

Applicable validation: plugin-level codes on the plugin manifest; skill-level codes on each nested skill; no cross-check between plugin name and individual skill names (they are independent by design — plugins can ship any number of skills under namespaced names).

### Claude-marketplace

A marketplace manifest that lists one or more plugins available for installation.

```
my-marketplace/
└── .claude-plugin/
    └── marketplace.json
```

A marketplace may **be one of its own plugins**, with `source: "./"` and a `plugin.json` beside its `marketplace.json`. The directory is then both, and `vat audit` reports it as each.

Applicable validation: marketplace-level codes.

## Detection

What a directory is, `vat audit` decides by which manifests are in it, and by nothing in them: `.claude-plugin/plugin.json` makes it a plugin, `.claude-plugin/marketplace.json` a marketplace, `SKILL.md` a skill. It is each one whose manifest is there, readable or not, and has a result for each. The answer is the same for a directory that is named and for one that the walk of a directory above it meets (`manifestsAt` and `hasManifest` in `packages/cli/src/commands/audit.ts`).

- Whatever it is, a named directory is walked, as a directory above it would be. A named plugin or marketplace is also asked what it declares, and its skills and plugins that the walk did not meet are audited (`tellOf`).
- A `.claude-plugin/` holding files directly in it, but neither manifest: `UNKNOWN_FORMAT`, and the directory is walked. An empty one, or one with only directories in it, says nothing.
- A link that git lists under the name of a registry file, leading to a directory: `UNKNOWN_FORMAT`. It is never walked.
- A manifest the system refuses to look for: `SCAN_PATH_UNREADABLE`, and the rest of the directory is audited.

## One Production Path for Skills

`vat claude plugin build` (`packages/cli/src/commands/claude/plugin/build.ts`) assembles a Claude-plugin's non-skill content and its skills through two different mechanisms — but only ONE of them ever produces a skill:

- **Packaging** (`packagePluginLocalSkills` in `build.ts`) runs every plugin-local skill (a skill under the plugin's own `skills/` source tree) through `packageSkillInto` — the identical packager pool skills (`vat skills build`) use, writing in place into the marketplace's staged tree. Each skill gets its own effective packaging config (`skills.config.<name>` merged over `skills.defaults`, keyed by the skill's declared name, then its directory path, then that path's last segment — `pluginLocalSkillConfigEntry`, the same lookup `vat verify` checks the plugin-tree copy with), so link-following, reference-rewriting, `files:` injection, and declared-test-input exclusion all apply exactly as they do for a pool skill. A skill whose packaged output fails post-build validation now **fails the plugin build**, holding plugin-local skills to the same bar `vat skills build` already holds pool skills to.
- **Tree-copy** (`packages/cli/src/commands/claude/plugin/tree-copy.ts`: `planPluginCopy` decides, `copyPlannedPlugin` copies) copies everything else under the plugin's source directory verbatim, except `.claude-plugin/` (owned by the `plugin.json` merge-write) and the directory of every skill the plugin holds, which the packager or the pool produces (`excludeSkillDirs`). What's left — `commands/`, `hooks/`, `agents/`, `.mcp.json`, root files, and any **non-skill** directory under `skills/` — has no packaging semantics of its own, so a byte-for-byte copy is correct for it.

A skill is therefore never tree-copied — `applyTreeCopiedSkillFiles` (the old function that re-applied `files:` semantics on top of a verbatim copy) no longer exists. Before this, a plugin-local skill's whole source directory shipped byte-for-byte: eval suites (answer keys included), scratch files, and un-rewritten links all shipped, `files:` had to be re-implemented on the tree-copy side to compensate, and no post-build validation ever ran against the result. "What ships in a skill" now has exactly one answer, regardless of whether the skill came from the shared pool or a plugin's own `skills/` tree.

### One listing, one answer

The plugin's skills are listed **once**, before anything is written (`planPlugins`), and both the packager and the tree-copy's exclusion list take that listing, never a second one of `skills/`. Two independent filters over the same directory would let a directory be excluded by one and skipped by the other, and it would then ship NOWHERE with no diagnostic.

That discovery — `listPluginSourceSkillDirs` in `packages/agent-skills/src/plugin-distribution-layout.ts` — defines what a plugin-local skill *is*, for the build, for `vat verify`, for the consistency check, and for skill-reference resolution alike. Every lane that asks whether a *discovered* skill is plugin-local asks `indexPluginLocalSkills` over it, matching the directory holding the skill's `SKILL.md` — never its name, never a path prefix. A plugin listed in several marketplaces yields one location per listing, and the first in config order is the skill's location. Why a skill under a plugin's `skills/` is *not* plugin-local — untracked, or nested inside another skill's directory — is answered by the same index (`exclusionOf`), which is what `PUBLISHED_SKILL_NOT_IN_PLUGIN`'s fix text reports:

- **A skill is a directory holding a `SKILL.md`.** A `shared/` helper dir, a `_templates/` dir, or the bare parent segment of a nested skill is not a skill; it has no packager, so the tree-copy is its only route into the bundle and it must not appear in the exclusion list.
- **Discovery is recursive, and yields PATHS.** Claude Code loads `skills/<group>/<skill>/SKILL.md`, so VAT packages it, at the same depth it was authored. A skill nested inside another skill yields only the outermost — the inner directory is part of the outer skill's own tree.
- **Discovery honors the same git visibility as the tree-copy** (tracked files only, inside a git repo). Both producers of a plugin's `skills/` tree must agree on which files exist at all; otherwise a gitignored or untracked skill directory — content the author kept out of the repo, and which `vat skills build` never discovers — gets published by one producer while the other would never have shipped it. A skill directory that exists on disk but is neither tracked nor gitignored is almost always one the author has not `git add`ed yet, so the build **warns** for it rather than dropping it silently; a deliberately gitignored one is silent, because ignoring it is the instruction.

### What a bundle may hold

`whetherEachShips` (`@vibe-agent-toolkit/utils/git`) decides whether a file may go into something VAT builds, and what to do
where it may not. The two functions that copy such a file, `copyIntoBundle` and `copyFileIntoMarketplace`, ask it and copy
the file it answers with, and so does what reads a text to ship it rewritten. The caller must say which project it is and who
named the file. (enforced by: `ship/judged-copies-only`, which in the folders that build, package or publish refuses every
use, by name, of a function that writes, copies, renames, links or archives, outside the functions it lists; its header says
what it does not see, and a new such folder has to be added to it. That each listed copy asks: one test of each)

It is asked about files. The first that applies decides:

| Case | Answer |
|---|---|
| The path, or where a link on it leads, is in git's own folder | refused |
| No link on the way, and the config or the plugin's folder names it | ships, ignored or not |
| Git or the system gives no answer | refused |
| The links and the file are not all in one repository | refused |
| No repository: every link and the file are in the project's folder | ships, else refused |
| The file is ignored | refused |
| It is in a submodule whose own repository is not there | refused |
| It is untracked, and outside the config's folder or in another repository | refused |
| A document names it through a link that is itself ignored | refused: nobody else has that link |
| Otherwise | ships |

So an ignored file ships only where the config or a plugin's own folder holds it by a path with no link on it. What made the
link does not matter: a package manager's, a workspace's and a build's own link are judged as any other. Links above the
project's folder are not judged, however a path or a link's text goes through them: the user opened the project that way. A Windows junction is a link. Letter case, the
Unicode form and Windows short names give the answer of the name on disk.

**Which repository says so.** The project's own is asked first, then each one nested in it on the way to the file, outermost
first, and none above the project's: a project is often itself a worktree in an ignored folder. Each is asked about the file
itself. The first that tracks or ignores it decides; after the innermost, the file is untracked. So what the project ignores
is refused though a clone or a worktree there tracks it, and what the project tracks ships though its folder has a `.git` of its
own. Where the project holds a submodule, the submodule is asked. A document's link is asked about in the same way.

- **A plugin's `source:` that is a link** must lead to a folder of the same repository that git tracks a file in. Each file in
  it is then judged by itself. A link that leaves the plugin's folder is refused whatever it leads to.
- **A finding for each file,** with two exceptions: a `.git` folder that a pattern or a plugin's folder takes in is one, and
  so are more than five files of a pattern or a plugin's folder through one link.
- **All at once:** a marketplace's named files and its plugins' folders are judged before either is written, and the files a
  publish adds before it copies the build.
- **A refused build leaves the output of the one before it.**
- `validation.severity` and `validation.allow` silence the finding. The file still does not ship.

What this does not see: a hard link, a folder swapped between the question and the copy, a git folder kept under another name
(`git init --separate-git-dir`), and an ignored file where no repository says so. `validate` and `audit` do not look inside a
plugin's folder; its build does.

**What else asks.** Where a command is given a path and no project, `judgingProject`
([`judging-project.ts`](../../packages/utils/src/io/git/judging-project.ts)) says which project is asked: the one that the
outermost link of the path stands in, else the one the path is in. A link that stands in no project decides nothing, since the
project was opened through it. So a file reached through a link that stands in no project is judged only by the project it is
in, and a path that goes through a link of a home folder that is itself a repository is judged by that repository.

- **The resource compiler:** `compile`, `generate-types` and the transformer, of each document. A refused one fails the
  command or the import. In no repository, as in a container it was left out of, the project is the folder above that declares a
  workspace, so that one package can import another. With no workspace it is the folder of the nearest config, else that of the
  nearest `package.json`, else the input folder. A pattern's documents, or an import's, ship where no link leads to them, ignored
  or not. The editor's plugin reads through links: it writes nothing.
- **`vat skills package`,** of the `SKILL.md` and of each document it links to, before it says what it found in them.
- **Every message that a file does not parse,** once the parse has failed (`quotableParserError` and `quotableFrontmatterError` in
  [`parser-error.ts`](../../packages/resources/src/parser-error.ts)). Of a file that a link leads to and that may not ship, it
  says only that it does not parse, and where if the parser gives the place. In no project nothing says that a file may not ship,
  so the message is left as it is. `vat audit` and `vat inventory` ship nothing, so they read a skill no config
  declares, and a plugin's own files, through links and refuse none; what parsed, such as a name, is reported as it is.
- **`vat claude org skills`,** of each file of the folder it uploads, as if a document named it: an ignored file is refused,
  though a config's `files:` names it, since an upload reads no config. A folder ignored as a whole, such as `dist/skills/<name>`,
  is sent as it is. `SKILL.md` is judged as the builds judge it. A `.git` and a `.DS_Store`, file or folder, are never sent.
- **`vat claude plugin build` and `vat ard emit`,** of the `package.json` it takes a version from.

`copyResources` does not ask: it follows no link out of its source folder, which is most often a build's own ignored output.
Its `exclude` leaves out a link that leads to an excluded file.

Skill sources from npm, a URL or a workspace refuse every link, and a published tree keeps links as links.

### The collision referee

One collision case remains, orthogonal to the package/tree-copy split above: a skill can be BOTH selected from the pool (via a plugin's `skills:` selector) AND present in the plugin's own `skills/` source tree. `resolveCollidingSkills` resolves this before either mechanism runs — the pool-packaged copy (already built by `vat skills build`) wins, and the plugin-local copy is neither packaged nor tree-copied. The winning copy lands at the **plugin-local skill's own authored path** (`skills/group/foo/` for a nested skill), not the default `skills/<fsName>`, so `DistributedSkillLocation.skillOutputDir` — and therefore `vat skill test` and `vat verify` — describes where the build really wrote it, referee or no referee.

It matches on the **declared name**, and only the declared name. Name is what makes two copies the same skill: a skill named `foo` authored in `skills/bar/` collides with pool `foo` just as surely as one in `skills/foo/`, and a nested `skills/group/foo/` collides too even though its directory path shares no segment with the pool copy's `skills/foo/`. A dirname-only comparison missed both — and in the nested case shipped two definitions of one skill, at two depths, inside a single plugin.

The directory name is deliberately NOT also matched: it over-matches. A plugin-local skill named `bar` living in `skills/foo/`, in a plugin that selects an *unrelated* pool skill `foo`, is not a collision — but a dirname comparison refereed `bar` away as though it were, so `bar` was neither packaged nor tree-copied and shipped NOWHERE, under a warning claiming a skill named `bar` had been "selected from the pool". What that case really is, is two DIFFERENT skills claiming one output directory. There is no correct winner, so the build **fails** with both names and the two ways to resolve it (rename the directory, or drop the pool skill from the selector).

## Inventory Layer

The shapes above describe what an artifact *is*; the inventory layer describes what an artifact *contains*. Every detector that walks a plugin/marketplace/skill/install consumes the same structural model: a vendor-neutral interface (`packages/agent-skills/src/inventory/`) plus concrete extractors (`packages/claude-marketplace/src/inventory/`). The inventory is the single source of truth for "what does this artifact structurally hold" — declared components from the manifest, components discovered on disk, cross-component references, and parse errors. `vat audit` and `vat inventory` both build from it; new detectors are pure consumers of the model and never re-walk the filesystem.

The four inventory kinds:

- **Marketplace** — `marketplace.json` plus the plugin entries it declares and any plugins discovered on disk under it.
- **Plugin** — `plugin.json` (or absent, for the skill-claude-plugin shape) plus the components it declares in tri-state form (`null` = auto-discovery, `[]` = explicit suppression, populated list = explicit declaration) and the components discovered on disk.
- **Skill** — `SKILL.md` frontmatter plus the linked and packaged files referenced from it.
- **Install** — `~/.claude/plugins/` (or any install root) and the marketplaces and plugins under it.

The inventory document carries no version label; it evolves freely under pre-1.0, and `kind` is its only discriminator. Output is available via `vat inventory <path>` as the `data.inventory` of its report (YAML or JSON; `--shallow` publishes the shallow projection, `serializedInventory` in agent-skills, under the same key).

## Skill Reference Resolution

The shapes above describe what an artifact *is*. This section describes how a command turns a **skill reference** — a bare name like `my-skill`, a path like `./dist/skills/x`, or a source spec like `npm:@scope/s@1.2.3` — into something testable or auditable. The full grammar is what `vat skill test run` accepts; `vat audit` and `vat skill review` currently accept the path forms only (see "the single entry point" below).

### The separator: build-vs-as-is

There is exactly one fork:

- **A config-declared skill → build → test the dist.** This isn't only a bare name: a `<path>` that points AT a declared skill's authored SOURCE directory resolves to the SAME `buildable` result as its name — VAT builds it with the real entry points (`packageSkill` for pool skills, `vat claude plugin build` for plugin-local skills), then tests the **built dist**. `--no-build` skips that build: it reuses an existing dist as-is (unrebuilt, possibly stale) if one is already present, but hard-fails (exit `2`) if no dist exists yet — it does NOT fall back to testing raw source. Only `--dry-run` degrades to raw source (and only when no dist exists yet).
- **Everything else → test as-is.** Source specs (`workspace:` / `npm:` / `url:` / `vendored`), a `<path>` at a declared skill's already-built DIST directory, and a `<path>` that maps to no declared skill at all are tested exactly as supplied — no build step.

### The load-bearing insight: source ≠ dist for declared skills

For a declared skill, **the authored source tree is not what ships.** `packageSkill` does link-following, reference-rewriting, nav-stripping, and `files:` injection (not `files:` alone) as it produces the dist. Testing the source therefore tests something users never install — the entire reason `buildable` exists. The dist is the only faithful subject.

### `resolveSkillReference` — the single entry point

[`resolveSkillReference(ref, cwd)`](../../packages/cli/src/skill-resolution/) (in `packages/cli/src/skill-resolution/`) is the **single, project-aware entry point** for turning a skill reference into a subject. It classifies a reference (the disambiguation ladder) and returns a `SkillReference` whose arm tells the caller what to do — never write a parallel path-only resolver beside it.

**Only `vat skill test` routes through it today.** `vat audit` and `vat skill review` do not: both take a **path only** (their `--help` says so — audit's argument grammar is path-or-git-URL, review's is a `SKILL.md` / `.md` / skill directory), and `vat skill review` resolves paths with its own `resolveSkillPath`. Each command consults `resolveSkillPackagingConfig` for that skill's *packaging options*, which is a different question from resolving the reference. Hand all three the same bare name of a declared skill and you get two different answers: `vat skill test run <name>` resolves it, builds it, and tests the dist; `vat skill review <name>` and `vat audit <name>` both report `Path does not exist`.

That gap is not cosmetic — it collides with the load-bearing insight above. Because review is path-only, `vat skill review <declared-skill-source-dir>` reviews the **authored source**, which for a declared skill is not what ships. The verdict describes a tree users never install. Converging the two lanes onto `resolveSkillReference` (so a declared skill resolves `buildable` and is reviewed as its built dist) is tracked separately; until then, treat the sentence above as the target state, not the current one.

The `SkillReference` arms:

- **`buildable`** — a declared skill: build (real entry points), then test the dist.
- **`source`** — test the tree/spec as-is (already-built dist, external source, or undeclared path). Carries an optional `declaredSkill` back-link (see below).
- **`name-miss`** — a bare name in a project that declares no such skill (error; lists known skills).
- **`not-found`** — not a path and no governing config to resolve a name against (error).

#### Path ↔ declared-skill linkage: two directions, two outcomes

A `<path>` is matched against a declared skill's directories in TWO directions, and the direction that hits decides whether the path builds:

- **Forward — path AT the SOURCE dir → `buildable`.** If the path points at a declared skill's authored SOURCE directory (dirname of its `SKILL.md`), `findDeclaredSkillForSourceDir` matches it and the resolver returns the SAME `buildable` result its name would — the path is built (real entry points), then the dist is tested. `--no-build` skips that build: an existing dist is reused unrebuilt (possibly stale); with no dist yet, it hard-fails rather than falling back to raw source — only `--dry-run` does that (and only when no dist exists yet).
- **Reverse — path AT the DIST dir → `source` + `declaredSkill` back-link.** If the path instead points at a declared skill's already-built `expectedDistDir`, the resolver attaches a `declaredSkill` link (name, `configRoot`, authored `sourcePath`) via `findDeclaredSkillForPath`, but does **not** rebuild it — it is staged **as-is**. This is the reverse of the forward match above: it walks up from the path (config-first, so a monorepo package config beats the repo `.git`) and matches it against each declared skill's forward-computed dist dir (both directions share `computeSkillDistribution`).

Both directions apply to the `path:<dir>` spelling too. That prefix exists only to disambiguate a path from a bare name; it is **not** a build directive, so `path:./skills/foo` and `./skills/foo` resolve identically. (`--no-build` remains the only build directive.) The other source specs — `workspace:`, `npm:`, `url:`, `vendored` — are not paths into the project tree and are never matched against declared skills.

Either direction lets `vat skill test` honor that skill's persisted `test:` config (model / evals / timeout / `test.build`) and resolve the authored eval suite relative to the **source** dir. A path that matches NEITHER direction is *config-blind*: it is tested as-is with no `test:` config, and the command warns (pointing at the name form). This keeps `resolveSkillReference` the single home for the name↔path mapping — no command re-derives it.

### Reference form → result arm

| Reference form | Result arm |
|---|---|
| bare name matching a declared skill | `buildable` (build → test dist) |
| bare name, undeclared, but an existing local dir | `source` (path, as-is) |
| bare name, undeclared, not a dir, inside a project | `name-miss` |
| bare name, no governing config, existing dir | `source` (path, as-is) |
| bare name, no governing config, not a dir | `not-found` |
| `<path>` at a declared skill's SOURCE dir | `buildable` (build → test dist; same contract as its name) |
| `<path>` at a declared skill's built dist | `source` (path, as-is) + `declaredSkill` back-link (honors its `test:` config) |
| `<path>` mapping to no declared skill (incl. the `./<name>` escape) | `source` (path, as-is — config-blind, never name-resolved) |
| `workspace:<pkg>` | `source` |
| `npm:<spec>` | `source` |
| `url:<u>` | `source` |
| `path:<dir>` | same as a bare `<path>` — the three `<path>` rows above apply (`buildable` at a declared skill's SOURCE dir, otherwise `source`) |
| `vendored` | `source` |

## Who owns what: SKILL.md, config.yaml, package.json

Skills, config and packaging each have one role, and the boundaries are intentional:

| Surface | Role | Owns |
|---|---|---|
| **`SKILL.md` frontmatter** | Portable skill metadata | Skill identity, description, triggers — the standard schema, never a VAT-specific field |
| **`vibe-agent-toolkit.config.yaml`** | VAT source of truth | All VAT-specific config — discovery globs, packaging, the `publish` flag, plugin assignment |
| **`package.json` `vat.skills`** | npm packaging hint | Which skills ship in this npm package (an array of skill names) — validated by `vat verify`, never read by `vat build` |

Rules that follow from the table:

- `vat verify` drives validation from config.yaml discovery and treats `package.json` as the
  suspect: a skill listed under `vat.skills` that config does not publish, or a published skill the
  list omits, is a consistency finding (`PACKAGE_JSON_LISTS_UNKNOWN_SKILL`,
  `PUBLISHED_SKILL_NOT_IN_PACKAGE_JSON`, `UNPUBLISHED_SKILL_IN_PACKAGE_JSON`).
- `publish: false` names an **in-place** skill — one used from the repo where it sits, never
  distributed. The effective value is the merged config (`skills.defaults.publish`, overridden by
  `skills.config.<name>.publish`; default `true`), read through `publishScope` (`pool` /
  `plugin-only` / `in-place`, over `isSkillPublished`) by every lane. An in-place skill is discovered and validated at source (`vat validate`,
  `vat skills validate`), **never bundled** by `vat build` / `vat skills build` (the build reports it
  under `skillsInPlace`; `--skill <name>` on one exits 1), **never expected** by `vat verify` (a stale
  bundle left in `dist/skills/` is still inspected), and outside the pool-side consistency checks
  (`SKILL_UNPUBLISHED` at info instead). Its packaging rules do not apply because no package exists:
  a link into `docs/` that is correct in the repo is not a broken link in a bundle nobody ships.
  `vat skill test` stages an in-place subject from its source directory and says so in
  `friction.json`.
- `publish` scopes the **pool** (`dist/skills/`) only. A plugin-local skill — a **git-tracked** skill
  directory under a plugin's `skills/` (what the claude phase packages; see
  [One listing, one answer](#one-listing-one-answer)) — ships with its plugin whatever `publish` says:
  the claude phase packages it and `vat verify` expects it. A plugin-local `publish: false` skill is
  therefore **plugin-only**, never **in place**: never counted in `skillsInPlace` or
  `bundlesInPlace`, counted in `skillsPluginOnly` instead, named on its own info line by
  `vat skills build` (and `--skill <name>` on one exits 1 pointing at the claude phase). A skill
  sitting under a plugin's `skills/` that git does not track ships nowhere, so under
  `publish: false` it is in place like any repo-only skill. A skill both
  discovered by `skills.include` and plugin-local skips the pool under `publish: false` and still
  ships in its plugin — so a project that builds with `vat build --only claude` and uses its other
  skills in place declares `skills.defaults.publish: false` once.
- Error messages always name the config mechanism, so a developer discovers the fix from the error.
- No VAT-specific fields in `SKILL.md` frontmatter — skills are portable artifacts.

## Decision Records

### AC-10d — Plugin-local `files:` deferred paths are out of scope for issue #127 / slice 2 of #129

**Status: SUPERSEDED.** The premise below no longer holds — see [One Production Path for Skills](#one-production-path-for-skills) above. Plugin-local skills are packaged through `packageSkill` and get the same `files:` / deferred-artifact handling pool skills always had; there is no longer a second, tree-copied surface for `files:` to be out of scope of. Kept for history.

**Original decision:** Plugin-local `files:` deferred paths are **out of scope** for this slice.

Tree-copied plugin-local skills (`vat claude plugin build`) had no `files:` surface of their own at the time — plugin-level `files[].dest` rejects `skills/…` paths, and tree-copied skills bypassed `packageSkill` entirely. As a result, the deferred-path wiring introduced in issue #127 (slice 2 of #129) applied exclusively to skills built through the packaging path (`packageSkill`).

A plugin-local `files:` deferred surface was deliberately **not** introduced here. The skill-stream (`packageSkill`) remained the sole owner of `files:`, and adding a parallel plugin-local deferred surface was deferred to the #129 engine slice (slice 3), where `DeferredArtifacts` becomes an engine input rather than a per-path co-change.

## See also

- [`docs/validation-codes.md`](../validation-codes.md) — every validation code by name, default severity, and applicable shapes.
- [`docs/skill-quality-and-compatibility.md`](../skill-quality-and-compatibility.md) — VAT's stance on structure, packaging, and compatibility.
- [`docs/research/2026-05-03-claude-plugin-loader-semantics.md`](../research/2026-05-03-claude-plugin-loader-semantics.md) — the Claude Code loader behavior behind the tri-state declared-vs-discovered model. Derived from **source review** of a shipped Claude Code build, not from observation: that document is `status: partially-conclusive` and its "Runbook for Empirical Verification" has never been executed.
