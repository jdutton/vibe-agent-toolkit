# VAT Validation Codes

For the project's *stance* on what each category of code exists to enforce — the reasoning behind every default severity and the confidence level we attach to each — see [Skill Quality and Compatibility — VAT's Stance](./skill-quality-and-compatibility.md). That doc articulates what VAT believes; this doc is the code-level reference.

See [validation-rule-design.md](./validation-rule-design.md) for the rule-addition policy, default-severity guidance, and graduation path that governs every code in this reference.

This reference lists every validation code VAT emits: the overridable finding codes (each a `validation.severity` / `validation.allow` key, with a section per code), the two meta-codes, the refusal codes (registered, but never a config key), and — at the end — the codes emitted by lanes with their own severity rules, which are documented but are not `validation.severity` keys. Use it to interpret CLI output and to configure overrides.

## Severity Model

- **`error`** — emit and **block** the build.
- **`warning`** — emit, do not block.
- **`ignore`** — do not emit (check still runs; result is discarded).
- **`info`** — structural reports (inventory, file counts); outside this framework, always emitted, never block.

Both `warning` and `info` are non-failing — neither ever flips the exit code; `info` is the quieter, display-only level (structural reports and low-confidence observations) while `warning` signals something the author should address.

No per-code blocking/non-blocking exceptions. If severity is `error`, it blocks. Every code.

## Configuring

In `vibe-agent-toolkit.config.yaml` under `skills.defaults` or `skills.config.<name>`:

```yaml
skills:
  config:
    my-skill:
      validation:
        severity:
          LINK_DROPPED_BY_DEPTH: error
        allow:
          LINK_DROPPED_BY_DEPTH:
            - paths: ["references/history.md"]
              reason: "deep background, left out on purpose"
              expires: "2026-09-30"
          SKILL_LENGTH_EXCEEDS_RECOMMENDED:
            - reason: "whole-skill concern; paths defaults to ['**/*']"
```

`validation.severity` sets class-level behavior; `validation.allow` suppresses specific `(code, path)` instances with an audit trail. `paths` is optional on allow entries and defaults to `["**/*"]` (the whole skill). Full docs in the `vibe-agent-toolkit:vat-skill-authoring` skill.

## Where an issue points — the four anchors

Every issue names up to four independent things, and each has its own field. None
is ever packed into another with a separator:

| Field | Means | Example |
|---|---|---|
| `location` | **The file you would open to fix this**, as a project-relative POSIX path | `packages/cli/SKILL.md` |
| `line` | 1-based line within `location` | `24` |
| `field` | Dotted pointer *inside* that document, or an RFC 6901 JSON Pointer for a `DATA_SCHEMA_ERROR` finding | `frontmatter.description` |
| `link` | A link href or target the issue is about — never the file to open | `./refs/missing.md` |

`location` is **always relative** and always forward-slashed, so a consumer can
resolve every finding against one known root, and a CI log never carries a
developer's home directory. Human output renders these as
`path:line (field)`.

A **link** finding is anchored to the file that *contains* the link, with the
target in `link`. Anchoring to the target would, for a missing target, name a
path that does not exist.

### What `validation.allow` globs match

`paths` entries are matched against an issue's **`location`** or its **`link`**.
For link codes, prefer naming the containing files:

```yaml
allow:
  LINK_OUTSIDE_PROJECT:
    - paths: ["resources/skills/**"]
      reason: "cross-repo text pointers, intentionally not bundled"
```

Globs written against a link's resolved *target* are depth-fragile — picomatch's
`**` does not cross a leading `../`, so each extra level of nesting needs its own
`../../../…` pattern.

## Command Scope

| Command | Severity applied | `allow` applied | Blocks on error |
|---|---|---|---|
| `vat skills build` | ✓ | ✓ | Yes (exit 1) |
| `vat skills validate` | ✓ | ✓ | Yes (exit 1) |
| `vat resources validate` | ✓ | ✓ | Yes (exit 1) |
| `vat audit` | ✓ (from the skill's governing config) | ✗ | Yes (exit 1) |

## Skill-resource rule catalog (single source of truth)

These are the intent-aware skill-resource codes decided by the shared verdict
engine (issue #129). The table below is the **spine**: its `Severity`,
`Description`, and `Fix headline` cells are asserted **equal to** the
`CODE_REGISTRY` entries by `packages/agent-skills/test/docs/validation-codes.test.ts`,
so the registry, this doc, and the runtime cannot drift. The runtime `message`
is dynamic (the headline plus per-issue detail such as the link href) and is not
asserted here. The longer "why / when it's fine / how to override" prose lives
once in each code's section below (linked from the `Code` cell).

<!-- BEGIN:rule-catalog (cells are asserted equal to CODE_REGISTRY by packages/agent-skills/test/docs/validation-codes.test.ts; nothing regenerates this block yet — edit the registry, then the row, and the test says when they disagree) -->

| Code | Severity | Description | Fix headline |
|---|---|---|---|
| [`LINK_OUTSIDE_PROJECT`](#link_outside_project) | error | Markdown link leads outside the project root, or to a file the project does not hold: in `.git`, in another repository through a link, or not in git. | Do what the message says, move the target inside the project, or remove the link. validation.allow silences the finding; the file still does not ship. |
| [`LINK_OUTSIDE_SKILL_DIR`](#link_outside_skill_dir) | ignore | Markdown link resolves to a file outside the skill's directory (inside the project). | Move the target into the skill directory to keep the skill self-contained. By default the target is bundled and the link rewritten silently; set validation.severity.LINK_OUTSIDE_SKILL_DIR to error (per skill under skills.config.<name>.validation, or tree-wide under skills.defaults.validation) to make validate and build fail instead of bundling, or to warning to bundle and report. |
| [`LINK_TARGETS_DIRECTORY`](#link_targets_directory) | error | A typed single-file reference (e.g. a packaging `files:` source entry) resolves to a directory instead of a file. | Point the `files:` source (or other single-file reference) at a specific file, not a directory. Navigational prose links to a directory are valid and do not trigger this code. |
| [`LINK_TO_UNBUNDLED_DIRECTORY`](#link_to_unbundled_directory) | warning | Markdown link targets a directory; directories are never bundled, so the target did not ship and the packaged link points at nothing. | Link the specific file inside the directory that the prose means — a directory cannot be packaged, and VAT does not resolve one to an index file. Set severity.LINK_TO_UNBUNDLED_DIRECTORY to ignore if the link is meant for a reader browsing the repository rather than for the packaged bundle. |
| [`LINK_TO_NAVIGATION_FILE`](#link_to_navigation_file) | warning | Markdown link targets a navigation file (README.md, index.md, etc.) which was excluded from the bundle. | Link to the specific content instead of the navigation file, or set severity.LINK_TO_NAVIGATION_FILE to ignore if this is intentional. |
| [`LINK_TO_AGENT_INSTRUCTION_FILE`](#link_to_agent_instruction_file) | error | Markdown link targets a repo-internal agent-instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) that no explicit files: entry declares; it is not bundled and the link is stripped from the packaged content. | Link the specific content the file describes; point the link at the file's canonical home as an absolute URL; or extract the shared part into a document intended for distribution. To ship the file deliberately, name it in an explicit (non-glob) skills.config.<name>.files entry — the file is then bundled and this link is rewritten to the declared dest. |
| [`LINK_TO_GITIGNORED_FILE`](#link_to_gitignored_file) | error | Markdown link targets a gitignored file; risks leaking ignored data into the bundle. | Link to a file git does not ignore, or remove the link. If the file is meant to ship, a build artifact say, name the file itself under skills.config.<name>.files. validation.allow silences the finding; the file still does not ship. |
| [`LINK_MISSING_TARGET`](#link_missing_target) | error | Markdown link target does not exist on disk and is not a declared build artifact. | Fix the link path, create the file, or declare it under skills.config.<name>.files as a build artifact. |
| [`LINK_TARGET_UNREADABLE`](#link_target_unreadable) | error | Markdown link target could not be checked: a read failure along its path left its existence, spelling, and anchor all unverified, and — when packaging — the target was not bundled either. Usually permissions; sometimes a transient errno (EMFILE/ENFILE/EAGAIN/EBUSY/ETXTBSY — re-run before investigating), a change racing the walk, or a target that is not a regular file (a named pipe, socket or device), refused unread. | Re-run first if the errno looks transient (EMFILE/ENFILE/EAGAIN/EBUSY/ETXTBSY) — the target may check out clean on a second pass. Otherwise fix the permissions on the path, link a regular file in place of a named pipe, socket or device, or investigate what changed mid-walk, then re-run. Set severity.LINK_TARGET_UNREADABLE to warning if a corpus is expected to contain entries the walk cannot read. What a downgrade costs: a target git ignores as written is still LINK_TO_GITIGNORED when its resolution fails (the leak check fails closed), but the gitignore check of a tracked path whose link hops the OS would not resolve is skipped with only this finding to show for it. |
| [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact) | info | Link targets a deferred build artifact declared in the skill files: config; it will exist after the build materializes it. | No action needed if the files: entry is correct. To silence, set validation.severity.LINK_DEFERRED_ARTIFACT: ignore. |
| [`LINK_TO_SKILL_DEFINITION`](#link_to_skill_definition) | error | Markdown link targets another skill's SKILL.md; bundling it creates duplicate skill definitions. | Link to a specific resource inside the other skill, or reference the other skill by name. |
| [`LINK_FROM_NON_ROUTABLE_FILE`](#link_from_non_routable_file) | warning | A bundled non-routable file (HTML) links to a file the walker did not follow, so the target is not in the bundle and the packaged link points at nothing. | Link the target from a markdown file in the bundle, declare it under skills.config.<name>.files, or set severity.LINK_FROM_NON_ROUTABLE_FILE to ignore if the packaged link is meant to resolve outside the bundle. |
| [`LINK_DROPPED_BY_DEPTH`](#link_dropped_by_depth) | warning | Depth counts hops from SKILL.md: SKILL.md's own links are depth 1, a link inside a depth-1 file is depth 2, and so on. This link was found deeper than the configured linkFollowDepth, so its target was not bundled and the packaged link points at nothing. A drop caused by an excludeReferencesFromBundle rule instead produces the sibling LINK_EXCLUDED_BY_PATTERN (info). | Raise linkFollowDepth, bundle the file via files config, declare the drop intentional with validation.allow, or exclude via excludeReferencesFromBundle.rules. |
| [`LINK_EXCLUDED_BY_PATTERN`](#link_excluded_by_pattern) | info | A reference was excluded from the bundle by an excludeReferencesFromBundle rule this project declared; the target did not ship. | No action needed if the exclusion is intended — the rule did exactly what it was configured to do. If the target should have shipped, narrow or remove the matching excludeReferencesFromBundle rule, or declare the file under skills.config.<name>.files. Set severity.LINK_EXCLUDED_BY_PATTERN to ignore to drop these from the report entirely. |
| [`PACKAGED_UNREFERENCED_FILE`](#packaged_unreferenced_file) | error | File in the packaged output is not referenced from any packaged markdown. | Add a markdown link or code-block mention in SKILL.md or a linked resource. A file consumed programmatically belongs in skills.config.<name>.files as a source/dest pair — a declared dest is exempt, so do NOT restate it in validation.allow. |
| [`PACKAGED_AGENT_INSTRUCTION_FILE`](#packaged_agent_instruction_file) | warning | A repo-internal agent-instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) is present in the scanned tree — a built skill bundle, an installed plugin, or a plugin source directory. | In a distributed tree (a built bundle or an installed plugin) remove the file, or move it outside the directory that is packaged. In a repo source tree, confirm first whether it ships: the build excludes agent-instruction files from the plugin tree-copy and from files: globs, so only an explicit files: entry naming it puts it in the output. If it must ship, set severity.PACKAGED_AGENT_INSTRUCTION_FILE to ignore so the exception is recorded in config. If an explicit files: entry already names this dest, vat build and vat verify honour it and stay silent; vat audit reports it anyway because a path-addressed scan cannot see the config that declared it. |
| [`TREE_PROVENANCE_INDETERMINATE`](#tree_provenance_indeterminate) | warning | Could not determine whether a scanned skill tree is repository source or a distributed artifact, because `git` could not be consulted; agent-instruction files present in the tree were left unclassified rather than silently accepted. | Make `git` runnable for this tree — install it, put it on PATH, or repair the repository whose `.git` directory could not be read — then re-run the audit. Set severity.TREE_PROVENANCE_INDETERMINATE to ignore if this environment deliberately has no git and the unclassified files are known to be repository source. |
| [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable) | warning | A path the command had to read could not be read — a directory it could not enter, or a file it could not open — so it was not scanned; findings from every readable sibling are still reported. | Make the path readable — check its permissions and ownership — then re-run. To drop it deliberately instead: vat audit takes --exclude, and a verb that reads a project config VAT can find honours severity.SCAN_PATH_UNREADABLE: ignore; other verbs have no lever, and their result stays a floor. |
| [`FILES_GLOB_DROPPED_NEVER_PACKAGED`](#files_glob_dropped_never_packaged) | warning | A `files:` glob matched a file that is never packaged into a skill bundle (an agent-instruction file such as CLAUDE.md, or a navigation file such as README.md); it was dropped and did not ship. | No action needed if the drop is intended — a glob is a net, not a declaration. To ship that specific file deliberately, add an explicit `files:` entry naming it (`source: <path>`); to stop matching it at all, narrow the glob. |
| [`FILES_GLOB_SKIPPED_NON_REGULAR_FILE`](#files_glob_skipped_non_regular_file) | warning | A `files:` glob matched something that is not a regular file (a symlink to a directory, a dangling symlink, a FIFO, a socket or a device node); it cannot be packaged and was skipped, so it did not ship. | Point the glob at regular files, or narrow it so it stops matching this path. To ship the contents a directory symlink targets, name the real directory in a glob of its own (`source: <real-dir>/**/*`) — a link cannot be packaged as one file. Set severity.FILES_GLOB_SKIPPED_NON_REGULAR_FILE to ignore if the skip is expected. |
| [`FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED`](#files_glob_matched_only_never_packaged) | warning | A `files:` glob matched only files that are never packaged into a skill bundle (agent-instruction files such as CLAUDE.md, navigation files such as README.md), so the entry ships nothing and `vat skills build` fails on it. | Name the file you intend to ship in an explicit (non-glob) `files:` entry (`source: <path>`), or point the glob at a directory that holds files which can be packaged. Widening the glob does not help — the never-package filter matches on basename at any width. Set severity.FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED to ignore if the entry is deliberately inert. |
| [`FILES_GLOB_MATCHED_NOTHING`](#files_glob_matched_nothing) | info | A `files:` glob currently matches no files; `vat skills build` fails on a glob that matches nothing, so the build will fail unless that artifact is produced first. | No action needed if the glob points at a build artifact your project produces before `vat skills build` runs — matching nothing beforehand is expected. Otherwise correct the pattern (a `files:` source resolves relative to the project root) or drop the entry. Set severity.FILES_GLOB_MATCHED_NOTHING to ignore to silence it everywhere. |
| [`PACKAGED_TEST_INPUT`](#packaged_test_input) | warning | A link or files: entry pointed into the skill's declared test input (its test.evals path) and was NOT packaged; test input — including the expected_output answer key — never ships to consumers. | No action needed — the build already excluded it. Remove the link or files: entry to silence this, or move the target out of the test.evals directory if it is genuinely a shipped resource. |
| [`PACKAGED_BROKEN_LINK`](#packaged_broken_link) | error | Link in the packaged output resolves to a file that is not present in the output. | Report the issue — this indicates a VAT bug. As a temporary workaround, set severity.PACKAGED_BROKEN_LINK to ignore while the underlying bug is fixed. |

<!-- END:rule-catalog -->

### Disambiguation map (symptom × intent → code)

The same surface symptom (a "broken" link or an "orphan" file) means different
things depending on **intent**. This view names the broken⇄orphan oscillation
and shows the `files:` edge as the resolving state once `DeferredArtifacts` is wired.

| Symptom | Intent behind the file | Resolves to |
|---|---|---|
| Broken link | Build artifact declared in `files:` (not yet materialized) | `LINK_DEFERRED_ARTIFACT` (info — resolves after build) |
| Broken link | Typo / wrong path at source | `LINK_MISSING_TARGET` |
| Broken link | `files:` **dest** VAT declined to package (its source is declared test input) | `LINK_MISSING_TARGET` + a `PACKAGED_TEST_INPUT` receipt — never deferred, because nothing will materialize it |
| Broken link | Could not be checked at source — a read along its path was refused (permissions, a transient errno, or a change racing the walk) | `LINK_TARGET_UNREADABLE` (existence unverified — this is not a confirmed missing target) |
| Broken link | Present in source but missing in **built** output | `PACKAGED_BROKEN_LINK` (link-rewriter bug — the issue's `fix` says to report it) |
| Broken link | Target a glob `files:` entry matched and the never-package filter dropped | `PACKAGED_BROKEN_LINK` (deliberate policy — same code, still blocking, but the issue's `fix` names this cause instead of blaming VAT) |
| Orphan file | Runtime asset loaded by a script | Declare in `files:` → no code (declaration is the resolution; the build's orphan check is given the dests it copied and exempts them) |
| Orphan file | Forgotten / undocumented doc | `PACKAGED_UNREFERENCED_FILE` (link it or remove it) |
| Orphan file | Copied by the packager, then orphaned by link rewriting | `PACKAGED_UNREFERENCED_FILE` + `PACKAGED_BROKEN_LINK` (a VAT inconsistency, not an author mistake) |
| Leaves the bundle | Links a file inside the skill's declared `test.evals` dir | `PACKAGED_TEST_INPUT` (warning — target not packaged, link rewritten away) |
| Leaves the bundle | Links a gitignored file | `LINK_TO_GITIGNORED_FILE` |
| Leaves the bundle | Links a gitignored file that IS a materialized `files:` build artifact | `LINK_DEFERRED_ARTIFACT` (info — expected post-build state, not a leak) |
| Leaves the bundle | Target outside the project root | `LINK_OUTSIDE_PROJECT` |
| Leaves the skill directory | Target inside the project but outside the skill's own directory (bundled, link rewritten) | `LINK_OUTSIDE_SKILL_DIR` (ignore by default — `error` for a self-contained skill, `warning` to report) |
| Directory target | Navigational prose link | *valid at source — no code. The packaged output strips it to plain text: bundled resources are flattened into `resources/`, so no authored directory survives to point at.* |
| Directory target | Typed single-file slot (`files:` source) | `LINK_TARGETS_DIRECTORY` |

**Known limit (not faked):** an asset loaded by a packaged script but neither
linked nor declared in `files:` cannot be distinguished from a forgotten orphan
without parsing the script — VAT reports it as `PACKAGED_UNREFERENCED_FILE`; the
resolution is to declare it in `files:`. See the "Out of scope" section of issue #129.

## Source-Detectable Link Codes

*Stance: see [Structure](./skill-quality-and-compatibility.md#structure).*

Static-analysis codes that fire anywhere markdown is analyzed — `vat resources validate`, `vat skills validate`, `vat skills build`, `vat audit`.

### `LINK_OUTSIDE_PROJECT`

- **Default:** `error`
- **What:** Markdown link leads outside the project root, or to a file the project does not hold: in `.git`, in another repository through a link, or not in git.
- **Why it matters:** Skills and resource bundles are self-contained artifacts. A link that escapes the project root cannot be resolved by the agent at runtime and signals a structural problem in how the content is organized.
- **Fix:** Do what the message says, move the target inside the project, or remove the link. `validation.allow` silences the finding; the file still does not ship.
- **Through a symbolic link:** also a target that a link leads to outside the project, into another repository or into `.git`, and an untracked one outside the config's folder; a `files:` entry or a `SKILL.md` too. The message says which: [what a bundle may hold](architecture/skill-packaging.md#what-a-bundle-may-hold).
- **Not the skill-directory boundary:** a link that stays inside the project but leaves the skill's own directory is [`LINK_OUTSIDE_SKILL_DIR`](#link_outside_skill_dir).

### `LINK_OUTSIDE_SKILL_DIR`

- **Default:** `ignore`
- **What:** Markdown link resolves to an existing file outside the skill's directory (inside the project). Every lane emits it: the packaging walker (`vat skills validate`, `vat skills build`, `vat build`, config-aware `vat audit`, and `vat claude plugin build` for a plugin-local skill) for each followed link whose target it bundles from outside the directory holding `SKILL.md`, and the config-free skill validator (`vat audit` on a skill no config declares, `vat claude marketplace validate`, `vat skills package`, `vat skills install`). A missing target is `LINK_MISSING_TARGET` / `LINK_INTEGRITY_BROKEN` instead, and a target outside the project root is only `LINK_OUTSIDE_PROJECT`, never both.
- **Why it matters:** by default VAT bundles the target and rewrites the link, so the skill works as packaged — hence `ignore`. A skill that must be self-contained (no link out of its directory, no rewriting) raises it.
- **Strict skill:** set `skills.config.<name>.validation.severity.LINK_OUTSIDE_SKILL_DIR: error` (or under `skills.defaults.validation` for every skill). `vat skills validate` and `vat skills build` then fail instead of bundling — an in-place (`publish: false`) skill included — and `vat claude plugin build` (the claude phase of `vat build`) fails on a plugin-local skill before its plugin is assembled. `warning` bundles and reports. `vat claude marketplace validate` honours `skills.defaults`; `vat skills package` / `install` read no config, and `vat audit` cannot raise it for an undeclared skill — declare the skill to make it strict.
- **Not [`LINK_OUTSIDE_PROJECT`](#link_outside_project):** that code fires for a target outside the **project root** and is an `error` because such a link cannot be right. Two boundaries, two codes, so an adopter can set one without moving the other.
- **Fix:** Move the target into the skill directory to keep the skill self-contained. By default the target is bundled and the link rewritten silently; set `validation.severity.LINK_OUTSIDE_SKILL_DIR` to error (per skill under `skills.config.<name>.validation`, or tree-wide under `skills.defaults.validation`) to make validate and build fail instead of bundling, or to warning to bundle and report.

### `LINK_TARGETS_DIRECTORY`

- **Default:** `error`
- **What:** A typed single-file reference (e.g. a `files:` source entry) resolves to a directory instead of a file.
- **Why it matters:** A single-file slot is opened or copied as exactly one file; a directory cannot satisfy that contract. Navigational prose links to a directory are valid and existence-checked — they do **not** trigger this code.
- **Fix:** Point the typed reference — a `files:` source, or any other single-file slot — at a specific file, not a directory.

> **Decision record D7 — directory index resolution (GitHub-style `docs/` → `docs/README.md`) is intentionally out of scope.** Because navigational prose links to a directory are now valid targets, there is no need to infer an index file; the directory link is simply allowed as-is. Implementing index resolution would add complexity for no benefit under the current model.

### `LINK_TO_UNBUNDLED_DIRECTORY`

- **Default:** `warning`
- **What:** A markdown link resolves to a directory. The link is valid where you wrote it — a reader browsing the repository follows it fine — but a directory is never packaged, so nothing at that path travels with the bundle.
- **Why it matters:** This used to be reported **nowhere**. The walker classified the link as `directory-target`, excluded the directory, and emitted no finding of any kind, so an author reading a clean report had no way to learn that the packaged prose now points at a path the bundle does not contain. The exclusion was correct; the silence about it was not.
- **Not [`LINK_TARGETS_DIRECTORY`](#link_targets_directory):** that code is for a **typed single-file slot** — a `files:` source entry that must resolve to one file — and it is an `error`. This one is for a navigational prose link, which D7 above deliberately keeps valid. Two different situations, two different remedies, two different severities; they never both fire for one reference.
- **Fix:** Link the specific file inside the directory that the prose means — a directory cannot be packaged, and VAT does not resolve one to an index file. Set `severity.LINK_TO_UNBUNDLED_DIRECTORY` to `ignore` if the link is meant for a reader browsing the repository rather than for the packaged bundle.

### `LINK_TO_NAVIGATION_FILE`

- **Default:** `warning`
- **What:** Markdown link targets a navigation file (`README.md`, `index.md`, etc.) which was excluded from the bundle.
- **Why it matters:** Navigation files are typically human-readable tables of contents excluded from skill bundles. Linking to one creates a dead reference inside the packaged output. Agents following the link at runtime find nothing useful.
- **Fix:** Link to the specific content instead of the navigation file, or set `severity.LINK_TO_NAVIGATION_FILE` to `ignore` if this is intentional.

### `LINK_TO_AGENT_INSTRUCTION_FILE`

- **Default:** `error`
- **What:** Markdown link targets a repo-internal agent-instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`) that **no explicit `files:` entry declares**. The walker does not bundle it, and the link is stripped from the packaged content — the shipped prose ends up pointing at nothing.
- **Why it matters:** These files are guidance *about the repository they live in*. Two harms, both observed on real corpora:
  1. **Silent mis-resolution.** Under `resourceNaming: basename`, two packages' `CLAUDE.md` files collide on a single destination. One wins, and every link to *either* source then resolves to the winner's content — the reader gets the wrong document with no error at read time.
  2. **Unintended instruction loading.** Claude Code loads `CLAUDE.md` files found in subdirectories under the working directory on demand, when it reads a file in that directory ([Claude Code memory docs](https://code.claude.com/docs/en/memory#how-claude-md-files-load)). A skill installed project-locally (`.claude/skills/<name>/`) sits under the working directory, so a bundled `CLAUDE.md` becomes live instructions the moment the agent opens a reference beside it. Skills installed outside the working directory (`~/.claude/skills`, plugin directories) are not exposed to this second harm; the first applies everywhere.

  `AGENTS.md` and `GEMINI.md` are not loaded as memory by Claude Code — it reads `CLAUDE.md`, and picks up an `AGENTS.md` only where a `CLAUDE.md` explicitly imports it (`@AGENTS.md`) or `/init` incorporates it. They are on the never-package list for the portability and collision reasons, and are treated identically to `CLAUDE.md`.

  <!-- @vendor-claim reviewed=2026-08-02 verify=Re-read https://code.claude.com/docs/en/memory — the "How CLAUDE.md files load" section for harm 2 (subdirectory CLAUDE.md files load on demand when Claude reads a file in that directory) and the "AGENTS.md" section for the AGENTS.md/GEMINI.md sentence. This claim is what the `error` default below rests on: if subdirectory CLAUDE.md files stop loading on demand, or AGENTS.md becomes a first-class memory file, re-argue the severity rather than reword the prose. -->

- **The cheapest correct fix is usually an absolute URL.** Most offending links point *upward* out of the skill directory (`../../packages/foo/CLAUDE.md`) at a file whose canonical home is a repository the reader can open. Replacing the relative path with the file's canonical URL keeps the reference, ships nothing, and clears the code — no config change at all. Distributed content that already links a `CLAUDE.md` this way is not flagged, because an absolute URL is not a local file reference.
- **Declaring the file is a real remedy, and it takes an EXPLICIT entry.** `source: docs/CLAUDE.md` in `skills.config.<name>.files` names the file; the walker honours that declaration, the file is bundled at the entry's `dest`, and this link is rewritten to point at it. A **glob** entry earns nothing here — a glob is a net, not a declaration, and the never-package filter drops these basenames out of its expansion (see [`FILES_GLOB_DROPPED_NEVER_PACKAGED`](#files_glob_dropped_never_packaged)). Weigh the declaration against the two harms above before reaching for it: for anything but a deliberately shipped template, one of the other three routes is better.
- **Fix:** Link the specific content the file describes; point the link at the file's canonical home as an absolute URL; or extract the shared part into a document intended for distribution. To ship the file deliberately, name it in an explicit (non-glob) `skills.config.<name>.files` entry — the file is then bundled and this link is rewritten to the declared dest.

### `LINK_TO_GITIGNORED_FILE`

- **Default:** `error`
- **What:** Markdown link targets a gitignored file; risks leaking ignored data into the bundle. Exempt when the target is declared under `skills.config.<name>.files` — a materialized, gitignored build artifact (e.g. a `dist/` output copied by a `files:` entry) is the expected post-build state, not a leak, and is downgraded to [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact) instead.
- **Why it matters:** Gitignored files are typically excluded for a reason — generated artifacts, secrets, or local-only state. Bundling them could expose sensitive data or break portability for anyone cloning the repo. Building the project must not turn a passing `vat skills validate` run red on artifacts whose gitignored-ness is by design.
- **Through a symbolic link:** a link that leads to an ignored file is this finding, and so is a `files:` entry or a `SKILL.md` that is one, a file the project ignores in a clone or a git worktree, and a document's link through a symbolic link that is itself ignored: [what a bundle may hold](architecture/skill-packaging.md#what-a-bundle-may-hold).
- **Fix:** Link to a file git does not ignore, or remove the link. If the file is meant to ship, a build artifact say, name the file itself under `skills.config.<name>.files`. `validation.allow` silences the finding; the file still does not ship.

### `LINK_MISSING_TARGET`

- **Default:** `error`
- **What:** Markdown link target does not exist on disk and is not a declared build artifact.
- **Why it matters:** Broken links in skill documentation mean agents hit dead ends when they follow references. This usually indicates a typo, a removed file, or a build-artifact path that needs declaring under `skills.config.<name>.files`.
- **Fix:** Fix the link path, create the file, or declare it under `skills.config.<name>.files` as a build artifact.

### `LINK_TARGET_UNREADABLE`

- **Default:** `error`
- **What:** Markdown link target could not be checked: a read failure along its path left its existence, spelling, and anchor all unverified, and — when packaging — the target was not bundled either. Usually permissions; sometimes a transient errno (`EMFILE`/`ENFILE`/`EAGAIN`/`EBUSY`/`ETXTBSY` — re-run before investigating), a change racing the walk, or a target that is not a regular file (a named pipe, socket or device), refused unread.
- **A link whose target the OS would not resolve:** in `vat resources validate` and every link check, a target inside the project whose path (or a link on it) the OS declined to resolve (`EACCES`/`EPERM`) or could not look at (`EIO`, `ESTALE`, the network errnos of a share, Windows' `UNKNOWN` — libuv answers it for a missing share and for refused credentials alike, `src/win/error.c:172` — and Windows' ambiguous `EINVAL` and `ENAMETOOLONG`, each of which libuv answers for more than one Win32 error, `:102-105`, `:129`; and any errno no table lists) is this finding at that link, naming the errno and its class — one finding for that one target, and the run goes on to report every other link. A target that resolves to nothing (`ENOENT`, `ENOTDIR`, a link cycle) is a missing target as before, and a target outside the project is not judged. Two exemptions: the realpath of a link on the path is taken only where the validator runs its gitignore checks, so in a project that is not a git repository, under `skipGitIgnoreCheck`, and for a source file git ignores, a link hop the OS would not resolve draws no finding here — the extent's `EXTENT_SYMLINK_TARGET_UNREADABLE` and every install lane still report it; a directory listing the OS refuses on the path is this finding in every case. Only the project root itself, refused, stops the run (`INPUT_UNREADABLE`).
- **When git gives no answer** about a target, as for a submodule another user owns, the skill commands report this finding too, and the target is not bundled (`vat resources validate`, which ships nothing, reports it only for a target behind a symbolic link): [what a bundle may hold](architecture/skill-packaging.md#what-a-bundle-may-hold). Make `git status` work in its folder, or, in a copy of a worktree or a submodule, leave out its `.git` file, which leads nowhere. A submodule whose own `.git` is gone is the same finding: the message says how to restore it, or how to make its files the project's own.
- **Not a missing target:** the distinction is the whole point of this code. [`LINK_MISSING_TARGET`](#link_missing_target) says *the path is not there*, and sends the author to fix a typo or create the file. This one says *the tooling could not find out whether the path is there*, which is an environment or permissions problem — following the missing-target remedy would have the author "create" a file that may already exist.
- **Why it matters:** Before this code existed on the packaging lane, an unreadable target simply **vanished**: it was skipped silently, producing no exclusion, no bundle entry and no finding, so the report described a corpus with one fewer edge in it than the one on disk. This code is now shared by two emitters rather than owned by one: the skill-packaging walker (`walk-link-graph.ts`) and the resources link-validator (`link-validator.ts`, `unreadableTargetIssue`) both deliberately reuse it for the identical class of read-along-the-path refusal, so the same unreadable file reads as the same finding regardless of which lane hit it first — this is a genuinely different failure from [`RESOURCE_UNREADABLE`](#resource_unreadable), which reports a resource the registry itself failed to read, not a link target.
- **Fix:** Re-run first if the errno looks transient (`EMFILE`/`ENFILE`/`EAGAIN`/`EBUSY`/`ETXTBSY`) — the target may check out clean on a second pass. Otherwise fix the permissions on the path, link a regular file in place of a named pipe, socket or device, or investigate what changed mid-walk, then re-run. Set `severity.LINK_TARGET_UNREADABLE` to `warning` if a corpus is expected to contain entries the walk cannot read. What a downgrade costs: a target git ignores as written is still `LINK_TO_GITIGNORED` when its resolution fails (the leak check fails closed), but the gitignore check of a tracked path whose link hops the OS would not resolve is skipped with only this finding to show for it.

### `LINK_DEFERRED_ARTIFACT`

- **Default:** `info`
- **What:** Markdown link in `SKILL.md` targets a path declared as a build artifact under `skills.config.<name>.files`, in either of two states: (1) the path does not exist on disk yet — VAT downgrades the [`LINK_MISSING_TARGET`](#link_missing_target) finding (`vat skills validate`) or the [`LINK_BROKEN_FILE`](#link_broken_file) finding (`vat resources validate`) to this info notice, because the artifact has not been materialized yet at source time; or (2) the path exists and is gitignored — VAT downgrades the [`LINK_TO_GITIGNORED_FILE`](#link_to_gitignored_file) / [`LINK_TO_GITIGNORED`](#link_to_gitignored) finding instead, because a gitignored build artifact is the expected state *after* a build has run, not a leak. Both lanes compute the same deferred-artifact set (same skill discovery + `files:` config merge), so they never disagree about the same link.
- **Why it matters:** Deferred artifacts are intentional: the file is generated by a build step declared in the `files:` config, so a broken-link error (before the build) or a gitignored-leak error (after the build) would both be false positives. The info notice keeps the situation visible without blocking the build — critically, **building the project must not turn a passing validate/audit run red** on artifacts whose gitignored-ness is by design.
- **Fix:** No action needed if the `files:` entry is correct. To silence the notice, set `validation.severity.LINK_DEFERRED_ARTIFACT: ignore`.

### `LINK_TO_SKILL_DEFINITION`

- **Default:** `error`
- **What:** Markdown link targets another skill's `SKILL.md`; bundling it creates duplicate skill definitions.
- **Why it matters:** Each `SKILL.md` is a skill entry point. Including one skill's entry point inside another skill's bundle causes the agent framework to register the same skill twice, leading to unpredictable trigger behavior.
- **Fix:** Link to a specific resource inside the other skill, or reference the other skill by name.

### `LINK_BROKEN_FILE`

- **Default:** `error`
- **What:** A local file link points to a non-existent file.
- **Why it matters:** A broken local link is a dead reference — an agent or human following it lands on nothing. In a resources-path document this almost always means a typo, a renamed file, or a target that was deleted without updating the link. Fires in the `vat resources validate` path (the packaging-oriented equivalent is [`LINK_MISSING_TARGET`](#link_missing_target)). A missing target declared under `skills.config.<name>.files` is downgraded to [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact) instead — `vat resources validate` reuses the same skill discovery and `files:` config merge as `vat skills validate`, so the two lanes agree on a given link's verdict. A target that exists but whose *Unicode normalization form* differs from the link's is deliberately not this code — it is the warning [`LINK_NORMALIZATION_MISMATCH`](#link_normalization_mismatch), because the file is really there and the link really opens on the author's machine.
- **Fix:** Fix the path or create the target file.

### `LINK_NORMALIZATION_MISMATCH`

- **Default:** `warning`
- **What:** A local file link resolves only after Unicode normalization. The link text and the filename on disk are the *same visible characters* stored in different normalization forms — precomposed NFC (`é` = `U+00E9`) versus decomposed NFD (`e` + `U+0301`). The two are different byte sequences, so they are different filenames to a byte-exact filesystem, but identical to a reader and to any tool that folds before comparing.
- **Why it matters:** This is the one link finding whose verdict depends on *which machine asks*. macOS/APFS and Windows reconcile the two forms at the syscall level, so the link opens on the author's machine, in their editor, and in a local preview — while on Linux/ext4 (CI, and most deploy targets) opening that exact spelling returns nothing at all. VAT reports it as a **warning rather than an error** for that reason: the file genuinely exists, the link genuinely works where it was written, and nothing about the target is missing. It is also why VAT does *not* report it as [`LINK_BROKEN_FILE`](#link_broken_file) — calling an existing accented file "not found" was a real false positive VAT used to emit, and folding both sides of the comparison fixed it; this code exists so that fix does not silently swallow the Linux-only breakage in the other direction. The message names both spellings with their non-ASCII characters escaped as code points, because printed literally the two are visually indistinguishable.
- **Fix:** Make the two spellings byte-identical. Prefer normalizing **both** sides to NFC — rename the file on disk to its NFC name and write the link in NFC — rather than rewriting the link to match an NFD name on disk: editors, browsers, and git checkouts routinely re-normalize typed text to NFC, so an NFD link is liable to be silently rewritten back and break again. Set `severity.LINK_NORMALIZATION_MISMATCH` to `ignore` if the corpus is only ever read on a normalization-insensitive filesystem.

### `LINK_BROKEN_ANCHOR`

- **Default:** `error`
- **What:** An anchor link (`file.md#section` or in-page `#section`) points to a heading or id that does not exist in the target.
- **Why it matters:** Anchor drift silently breaks deep-links. The file resolves, so the link looks valid, but the reader lands at the top of the document instead of the cited section — the worst kind of broken link because it is invisible until followed.
- **Fix:** Fix the fragment to match an existing heading slug, or fix the target heading.
- **Explicit ids count, not just heading slugs.** A markdown document that declares `<a id="short"></a>` (or a legacy `<a name="short">`, or an `id` on any raw-HTML element) contributes that id as a fragment target, exactly as GitHub does — so a short hand-written anchor above a long heading resolves instead of being reported broken. Only raw-HTML nodes are read: an `id=` shown inside a fenced block, an indented block, or a backticked span is being *documented*, not declared, and is never indexed. Markdown ids are matched case-insensitively (markdown's fragment policy is case-folded), which is marginally more permissive than a browser. This is unconditional for markdown — the `--check-html-anchors` opt-in governs `.html` *targets*, whose fragments are frequently defined at runtime by JS and so are not statically authoritative.

### `LINK_UNKNOWN`

- **Default:** `warning`
- **What:** A link could not be classified into any recognized link form (local file, anchor, external URL, mailto, etc.).
- **Why it matters:** An unclassifiable link usually indicates a malformed reference or an unsupported scheme. A warning (not an error) because the link engine cannot prove it is broken — only that it does not recognize the form. The markdown-link counterpart to the frontmatter [`frontmatter_unknown_link`](#frontmatter_unknown_link).
- **Fix:** Use a recognized link form.

### `LINK_TO_GITIGNORED`

- **Default:** `error`
- **What:** A tracked file links to a gitignored file. Exempt when the target is declared under `skills.config.<name>.files` — a materialized, gitignored build artifact is the expected post-build state, not a leak, and is downgraded to [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact) instead.
- **Why it matters:** A committed document declaring a dependency on a gitignored target breaks portability — anyone cloning the repo gets the document but not the target. It also risks treating local-only or generated content as if it were part of the published artifact. Distinct from the skills-packaging code [`LINK_TO_GITIGNORED_FILE`](#link_to_gitignored_file), which guards against leaking ignored data into a *bundle*; this code fires in the `vat resources validate` path and the two coexist intentionally.
- **Through a symbolic link:** the file the link leads to is judged as well as the link. The project's own repository is asked first, so a file it ignores is this finding though a clone or a git worktree there tracks it. A submodule is asked about its own files: an ignored one is this finding, a tracked one is not. A link to a folder is judged by its own path alone.
- **Fix:** Link a tracked target, or remove the link. If the target is a build artifact, declare it under `skills.config.<name>.files` instead.

### `LINK_UNRESOLVED_REFERENCE`

- **Default:** `warning`
- **What:** A reference-style link (`[text][label]`, or the collapsed `[label][]` form) has no matching `[label]: url` definition anywhere in the document. Only the full and collapsed forms are detected; a bare shortcut reference (`[label]` alone, no second bracket pair) is an explicit non-goal — bracketed prose is ubiquitous in ordinary writing and would be a false-positive firehose. Detection is **single-line only**: a reference whose text or label spans a line break is not detected, since the raw-source scan works line by line.
- **Why it matters:** CommonMark resolves link references at *parse time*. Without a matching definition, the construct is never a link at all — it degrades to literal bracketed text, rendered verbatim to the reader. An AST-based checker is structurally blind to this: no `linkReference` node is ever produced for the dangling case, so nothing downstream of the parser can catch it without a dedicated raw-source scan. `warning`, not `error`, because the document still renders and the skill still functions — only the reference silently fails to become a link.
- **Fix:** Add the missing `[label]: url` definition, or rewrite as an inline link `[text](url)`.
- **Deliberately heuristic — tuned for precision:** `needle.get(url[, options][, callback])` and `the host application[3][4][8].` are *syntactically* full reference links; they render literally for exactly the same reason a typo does, so no CommonMark rule separates them from a genuine mistake. The detector therefore rejects occurrences whose label does not look like a label a human would define, and **trades recall for precision** — labels that are purely numeric (`[text][1]`), single-character (`matrix[i][j]`), punctuation-edged (`, options`), or alphanumeric-free are never reported, and neither is link text beginning with punctuation other than `!`. Code spans, fenced blocks, raw HTML (including HTML comments), YAML frontmatter, and the destination (url/title) of links, images, and definitions are masked out. Measured on a 1,822-document real-world markdown corpus (npm package READMEs plus this repo's own tracked markdown): **30 hits before tuning (5 genuine, 25 false) → 5 hits after (5 genuine, 0 false) on that corpus.** This is a property of the corpus, not a general guarantee — an unbackticked multi-char bracket subscript in prose (`config[section][option]`, `Dict[str][int]`) still satisfies every plausibility heuristic and will still be reported. Implementation and per-heuristic rationale: `packages/resources/src/unresolved-references.ts`.

## HTML Well-Formedness Codes

Unlike the link codes above, this code is HTML-specific and is **not** a link code. It fires only in the `vat resources validate` path — emitted by `ResourceRegistry` while parsing `.html`/`.htm` resources — and does not run under `vat skills validate`, `vat skills build`, or `vat audit`.

### `MALFORMED_HTML`

- **Default:** `info`
- **What:** An HTML resource has well-formedness problems (unclosed tags, stray characters, misnested elements) reported by the HTML parser.
- **Why it matters:** Malformed markup parses unpredictably across browsers and tools, and can hide or mangle the links VAT extracts. Surfaced as `info` because browsers are lenient and most pages still render.
- **Fix:** Fix the markup the parser flags. Raise severity via `validation.severity.MALFORMED_HTML` to enforce well-formedness.

## Frontmatter Link Codes

Validation codes that fire when a collection's frontmatter schema declares a URI-family `format` (`uri-reference`, `uri`, `iri-reference`, `iri`) on a field and `vat resources validate` walks those values through the same engine as markdown link checking. Disabled per-collection via `validation.checkFrontmatterLinks: false` or globally via `vat resources validate --no-check-frontmatter-links`. See [Frontmatter link validation](./guides/collection-validation.md#frontmatter-link-validation).

### `FRONTMATTER_MISSING`

- **Default:** `error`
- **What:** A collection's schema requires frontmatter but the file has none.
- **Why it matters:** When a collection's frontmatter schema declares required fields, a file with no frontmatter block cannot satisfy the contract. The absence is almost always an authoring oversight — the file was added to a schema-governed collection without the metadata the collection expects.
- **Fix:** Add the required frontmatter block to the file, or move the file out of the schema-governed collection if it is not meant to carry metadata.

### `FRONTMATTER_INVALID_YAML`

- **Default:** `error`
- **What:** The file's frontmatter block failed to parse as YAML.
- **Why it matters:** A frontmatter block that does not parse cannot be validated or consumed downstream. The metadata is effectively lost, and tooling that depends on it (collection schema validation, link checking, indexing) silently sees an empty document.
- **Fix:** Fix the YAML syntax in the frontmatter block (indentation, quoting, unescaped special characters).

### `FRONTMATTER_SCHEMA_ERROR`

- **Default:** `error`
- **What:** The file's frontmatter parsed as YAML but failed JSON Schema validation for its collection — or the collection's `frontmatterSchema` could not be loaded: a path naming no file, a schema that does not parse or compile, or an npm bare specifier that resolves to nothing (the package is not installed, or its `exports` target is not on disk) or to a package Node cannot read (a malformed or unreadable `package.json`, an invalid `exports` map). The message says which; for the last two, install, rebuild or repair the package it names.
- **Why it matters:** A schema validation failure means the metadata violates the contract the collection declares — a missing required field, a wrong type, or a disallowed extra field under `strict` mode. Downstream consumers relying on the schema's guarantees will misbehave.
- **Fix:** Make the frontmatter conform to the collection's schema — add missing required fields, correct field types, or remove disallowed fields.

### `FRONTMATTER_LINK_BROKEN`

- **Default:** `error`
- **What:** A frontmatter value at a JSON Schema position with a URI-family `format` resolves to a relative path that does not exist on disk.
- **Why it matters:** The schema author's explicit `format: "uri-reference"` declaration is a contract that this field points at a real artifact. A broken value silently passes AJV validation today and only surfaces when an agent or human follows the link.
- **Fix:** Correct the path, create the target, or remove the field. The `frontmatter_link_broken` markdown-link equivalent is [`LINK_MISSING_TARGET`](#link_missing_target).

### `FRONTMATTER_ANCHOR_MISSING`

- **Default:** `error`
- **What:** A frontmatter URI-reference value contains `#anchor` and the anchor does not match any heading slug in the target file.
- **Why it matters:** Anchor drift silently breaks deep-links from frontmatter (e.g., `adr_citations[0].adr: docs/adr/0007.md#decision`). Agents and humans following the reference land at the top of the file instead of the cited section.
- **Fix:** Update the anchor to match a heading slug in the target, or drop the `#anchor` portion if no specific section is meant.

### `FRONTMATTER_LINK_TO_GITIGNORED`

- **Default:** `error`
- **What:** A non-gitignored file references a gitignored target via a URI-reference frontmatter field, directly or through a symbolic link: the same question as [`LINK_TO_GITIGNORED`](#link_to_gitignored) asks of a link in the text.
- **Why it matters:** Same risk as the markdown-link equivalent: a committed file claims a dependency on a target that isn't tracked, breaking portability for anyone cloning the repo and risking exposure of locally-only content.
- **Fix:** Reference a file git tracks. The markdown-link equivalent is [`LINK_TO_GITIGNORED_FILE`](#link_to_gitignored_file).

### `FRONTMATTER_UNKNOWN_LINK`

- **Default:** `warning`
- **What:** A frontmatter URI reference could not be classified — it uses an unknown URI scheme (e.g., `tel:`, `javascript:`, `git+ssh:`) or a form the link engine does not recognize.
- **Why it matters:** URI-family fields are expected to be `http(s)://`, `mailto:`, or local path references. Unknown schemes typically indicate a typo, a paste error, or a deliberately unsupported protocol that won't resolve at runtime. A warning (not an error) because an unclassifiable reference is a signal to review, not a guaranteed breakage. Distinct from the markdown-link [`LINK_UNKNOWN`](#link_unknown) so severity can be configured per surface.
- **Fix:** Use a recognized reference form — correct the value to a supported scheme, or add a `pattern` constraint to the field if a specific allow-list is required.

## Data Schema Codes

*Fire when a collection declares `dataSchema` and its claimed data files are checked against it.*

### `DATA_SCHEMA_ERROR`

- **Default:** `error`
- **What:** A claimed data file's document fails the collection's `dataSchema`, or the schema (or a `$ref` in its closure) fails to load or compile. The line is the failing node's; `field` is an RFC 6901 JSON Pointer to it. A multi-document file names the document: a YAML stream's document, or a JSON Lines (`.jsonl`, `.ndjson`) file's record, counted without its blank lines and placed at the record's own line. No value excerpt is shown.
- **Fix:** Make the file conform, or fix the schema the message names.

### `DATA_SCHEMA_UNVALIDATED`

- **Default:** `error`
- **What:** A claimed data file has no value to validate against the collection dataSchema, so it was not checked. Never a pass. Reasons: `resources.extractors.data.exclude` routes it away; it is a credentials kind, whose values VAT never extracts; it is an `.npmrc` or `.yarnrc.yml` (key allowlist, partial value); it is a symbolic link, which VAT does not follow; the run could not admit it (it was enumerated, and its `RESOURCE_UNREADABLE` or parse-refusal finding names why); a YAML mapping repeats a key as YAML compares keys (the extractor's `DATA_YAML_DUPLICATE_KEY`: a scalar by tag and canonical value, a collection by tag and content, an alias as the node it names, so `~`, `null` and an empty key are one key, `1` and `0x1` one, `[a]` and `[ a ]` one, and `1` and `1.0` two), at the second key's line and column; two keys YAML holds apart that VAT's data facts key alike by their text (`"1"` and `1`, `!foo x` and `x`), at the later key; or an extraction failure. The credentials and allowlist reasons are properties of the file itself. A parse error (in a JSON Lines file, the first record that does not parse, at its line and column, leaves the whole file unvalidated), a lone surrogate, a YAML version VAT does not read, bytes that are not text, or a size cap (`PARSE_LIMIT_EXCEEDED`) is `defective`; a time limit, a heap or stack cap, a dead worker, or a file that vanished or changed during the run is `refused`; a file that could not be read is either, by its fault. Only a file's own bytes decide a parse error, a lone surrogate, a YAML version or bytes that are not text; a size cap is configurable and a heap or stack cap is the machine's, so those are this run's answers. A failure reads `<state> <code>`, then the line and column when it has one, then what the code means (for a file that could not be read, the filesystem fault and what fixes it); the file is never quoted. A claimed path with no admitted file still claims: its collection is never reported `DATA_SCHEMA_INERT` for it.
- **Fix:** By the reason the message names: for a defective file, fix the file; for a repeated YAML key, remove the repeat; for two keys VAT cannot tell apart (keys YAML holds apart that share their text, such as "1" and 1), rename one of them; for a refused file, by what its message names: after a time limit, a worker that died or a file that changed under the run, run again (one refused at the time limit on every run is too large or intricate to parse in time, so make it smaller or simpler); past a heap or stack cap, make the file smaller or simpler; past the bytes of rows a run with the projection store off may hold, run with the store on; for a file the run could not admit, fix what its own finding names, then run again; for a file resources.extractors.data.exclude routes away, take it out of that list to have it checked; for a symbolic link, replace it with the file it points to; for a credentials file or a key-allowlist file (.npmrc, .yarnrc.yml), it is never checked, so leave it out of the collection with its include or exclude.

### `DATA_SCHEMA_INERT`

- **Default:** `warning`
- **What:** A collection with `dataSchema` claims no data file in the run's population: its `include` globs match no `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl`, `.ndjson` or `.npmrc` file inside the project and outside `resources.exclude`. A claim needs no `resources.include` entry. Reported only for a whole-project crawl (no path argument, or the project root as the path); under `--collection`, only for that collection.
- **Fix:** Correct the collection's `include`/`exclude`, or remove `dataSchema`.

## External URL Codes

Codes that fire when `vat resources validate` checks external `http(s)://` links by issuing network requests. Network checks are opt-in and best-effort — all three default to `warning` because a failed request may reflect a transient outage, a rate limit, or a network condition on the validating machine rather than a genuinely broken link. Set the relevant `severity` to `ignore` to disable a class, or use `validation.allow` to suppress specific URLs.

### `EXTERNAL_URL_DEAD`

- **Default:** `warning`
- **What:** A server answered for an external URL with a status that does not count as a working link: any but 200, 206, 301, 302, 307 and 308, after redirects are followed. A 429 is reported here once its retries are used up. A link to a host that a [`resources.linkAuth`](#authenticated-external-link-codes) provider claims is judged by that provider's `check.aliveStatus` instead of this list, and its 401, 403, 404 and 410 have codes of their own; only its other statuses, such as a 429 or a 5xx, are reported here.
- **Why it matters:** Such a status usually means the linked resource moved, was removed, or requires auth the validator does not have. Readers following the link hit an error page. A warning rather than an error because the status may be transient (a 503) or environment-specific: for a plain `http:` link, a proxy's own 403 cannot be told from the server's.
- **Fix:** Read the status in the message. 404 or 410: fix or remove the link. 401 or 403: the page needs a login or refuses automated requests, so open it by hand; then add a `resources.linkAuth` provider for the host, or waive the link with `validation.allow`. 429, or a 5xx other than 501: the server was busy or failing, so run again later. Any other status: open the link, and if the page is right, waive the link with `validation.allow`. When a page that was reported works again, run once with `--no-cache`, because most answers are cached for up to 24 hours. Or set `severity.EXTERNAL_URL_DEAD` to `ignore`.

### `EXTERNAL_URL_TIMEOUT`

- **Default:** `warning`
- **What:** No connection, or no response headers, in the time allowed (see [the limits](external-url-validation.md#how-a-link-is-checked)).
- **Why it matters:** A timeout may mean the host is slow, the link is dead, or the validating machine's network is constrained. The ambiguity is why this is a warning — a timeout is not proof the link is broken.
- **Fix:** Run again, since a timeout is not cached; check that this machine can reach the host, through a proxy if your network needs one; or set `severity.EXTERNAL_URL_TIMEOUT` to `ignore` for known-slow hosts. The time limits are fixed.

### `EXTERNAL_URL_ERROR`

- **Default:** `warning`
- **What:** An external URL got no usable answer: DNS failure, connection refused or reset, TLS error, a proxy that failed or refused, too many redirects or a redirect to something that is not an http or https URL, a link that is not a valid URL, or a [`resources.linkAuth`](#authenticated-external-link-codes) header that cannot be sent.
- **Why it matters:** This often reflects a transient DNS or connectivity problem on the validating machine rather than a genuinely broken link, so it is surfaced as a warning rather than blocking the build.
- **Fix:** Read the message: it names the cause. If the link is not a valid URL, correct it. For a request `not sent` because of a header, correct the headers or the token that the host's `resources.linkAuth` provider sends. For `proxy failed`, check the proxy settings (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`). For anything else, check the name of the host, whether this machine can reach it, its certificate and where it redirects. Then run again, since a failure is not cached; or set `severity.EXTERNAL_URL_ERROR` to `ignore` if the host is meant to be unreachable from here.

## Authenticated External Link Codes

Codes that fire when `vat resources validate` checks external links whose host is claimed by a provider in `resources.linkAuth` (e.g. private GitHub repos, SharePoint files). The validator issues an authenticated request via the configured token source and classifies the response; outcome-to-code mapping is per-provider because hosts disagree about what a 404 means (GitHub masks `403 access-denied` as `404`; Microsoft Graph distinguishes cleanly). They are all configurable like any other code (`validation.severity` / `validation.allow`); the provider's `check` block routes an outcome to a *code*, never to a *severity*.

### `LINK_AUTH_DEAD`

- **Default:** `error`
- **What:** An authenticated external link returned `404` or `410` from a host whose provider declares `notFoundMeaning: dead` (i.e. honest-404 hosts like SharePoint). The request was authenticated, so `404` here is not a permissions problem — the resource is missing.
- **Why it matters:** Unlike the anonymous external-URL check, an authenticated 404 against an honest-404 host is high-confidence evidence of link rot, which is why this is the only `LINK_AUTH_*` code that defaults to `error`. The provider declares this property; hosts that mask access-denied as 404 instead use [`LINK_AUTH_DEAD_OR_UNAUTHORIZED`](#link_auth_dead_or_unauthorized).
- **Fix:** Fix or remove the link; once the page is back, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set `severity.LINK_AUTH_DEAD` to `ignore` if the path is expected to be transient.

### `LINK_AUTH_DEAD_OR_UNAUTHORIZED`

- **Default:** `warning`
- **What:** An authenticated external link returned `404` from a host whose provider declares `notFoundMeaning: ambiguous` (i.e. hosts that mask `403 access-denied` as `404`, like GitHub). The link is either rotted *or* inaccessible to the current identity — the response alone cannot distinguish.
- **Why it matters:** GitHub deliberately does not leak existence of private resources via `403`; both "the file doesn't exist" and "you don't have permission to see this file" return `404`. The checker cannot prove rot, so this is a warning rather than an error. Contributors on a repo where some links point at resources they lack access to will see warnings, not red builds.
- **Fix:** Verify the URL by hand (or with a more-privileged token) to disambiguate; fix or remove if rotted; once access is fixed, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set `severity.LINK_AUTH_DEAD_OR_UNAUTHORIZED` to `ignore` if cross-identity ambiguity is expected.

### `LINK_AUTH_FORBIDDEN`

- **Default:** `warning`
- **What:** An authenticated external link returned `403`: the configured identity is authenticated, but the resource refuses access. (Only fires for hosts that emit honest `403`s — see `LINK_AUTH_DEAD_OR_UNAUTHORIZED` for hosts that mask access-denied as `404`.)
- **Why it matters:** A `403` is a permissions signal, not link rot. Treating it as an error would block builds whenever a contributor lacks access to some linked resource — common on cross-team docs. The remedy is granting access or switching identity, not editing the link.
- **Fix:** Grant the identity access to the resource; switch to an identity that has access; once access is fixed, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set `severity.LINK_AUTH_FORBIDDEN` to `ignore` if cross-identity inaccessibility is expected.

### `LINK_AUTH_UNAUTHORIZED`

- **Default:** `warning`
- **What:** An authenticated external link returned `401`: the token sent with the request was missing, expired, or invalid for the resource's auth scheme.
- **Why it matters:** Usually a configuration or session problem — the token source resolved a value, but the host rejected it. The link itself may be perfectly fine. Strict CI lanes that should fail on stale credentials can promote this to `error`.
- **Fix:** Refresh the token (e.g. `gh auth login`, `az login`); check the `token` config in `resources.linkAuth`; or promote `severity.LINK_AUTH_UNAUTHORIZED` to `error` on strict CI lanes.

### `LINK_AUTH_UNVERIFIED`

- **Default:** `warning`
- **What:** A provider in `resources.linkAuth` claims this host, but no token source resolved — none of the configured env vars or argv commands produced a non-empty value, so no authenticated request was attempted. This is the **only** condition that carries this code: a provider that could not build the request at all is [`LINK_AUTH_PROVIDER_ERROR`](#link_auth_provider_error), and a provider that does not compile refuses the run before any link is looked at (below).
- **Why it matters:** External-URL checking is opt-in, so silently skipping links the project asked to check would be misleading. But `unverified` is not link rot — the link may be fine; the validator just couldn't authenticate. The fix is configuration, not link editing. (`unverified` outcomes are never cached, because the result flips the moment a token appears.)
- **Fix:** Configure a `token` source (env var or argv command); log in to the underlying CLI (e.g. `gh auth login`, `az login`); or set `severity.LINK_AUTH_UNVERIFIED` to `ignore` if running without auth is intentional.

### `LINK_AUTH_PROVIDER_ERROR`

- **Default:** `error`
- **What:** A provider in `resources.linkAuth` claims this host but could not build the authenticated request for this URL — a template read a capture the matching rule did not produce, or a transform refused the value — so the link was neither authenticated nor checked anonymously.
- **Why it matters:** This used to be reported as `LINK_AUTH_UNVERIFIED`, whose remedy invites a token-less CI lane to set that code to `ignore`. With the override in place, a broken provider produced a green run whose `linksChecked` counted links nothing had fetched. A provider that fails is a defect in the config, not a missing credential, so it carries its own code at `error` and no remedy here suggests silencing it.
- **What never reaches this code:** a `when` regex that does not compile, a template with an unterminated `${` or an unknown transform, a `vars` name colliding with a capture, a template naming a capture no rule declares, or a `match.host` glob picomatch refuses. Those are knowable from the config alone, so `vat resources validate` (and every other command that loads `resources.linkAuth` — `vat validate`, `vat resources scan`, `vat rag index`) refuses the run for them at config load, with or without `--check-external-urls` — exit 2, with a message naming `providers[<n>]`, the host and the field, e.g. `resources.linkAuth providers[0] (host "github.example"): rewrite[0].when — Invalid rewrite rule "when" regex: …`. What is left for this code is per-URL: a declared capture group such as `(?<query>\?.*)?` that did not participate in this particular match.
- **Fix:** Fix the provider: make every capture the template reads mandatory in that rule's `when` (or give the rule a `to` that does not read it), then re-run. The message names the host, the template and the missing name.

## Packaging-Only Codes

*Stance: see [Packaging](./skill-quality-and-compatibility.md#packaging).*

Only meaningful when a skill is actually being bundled. Most fire from `vat skills build` (and its pre-flight in `vat skills validate`), but not all of them do — a few belong to the post-build and scan lanes instead (`vat verify`, `vat audit`, `vat claude plugin build`). **Each code's own section names the verbs that emit it; read that rather than assuming this heading.**

### `LINK_FROM_NON_ROUTABLE_FILE`

- **Default:** `warning`
- **What:** A bundled **non-routable** file — currently HTML — links to a file the walker did not follow, so the target is not in the bundle and the packaged link points at nothing.
- **Membership vs. routability:** VAT parses HTML, so a bundled `.html` page *is* a registry member: its links are known and the packager rewrites them to point at bundled copies. It is not **routable** — VAT does not walk *through* it to pull its link targets into the bundle. HTML is a leaf you can read, not a door you walk through. Routing is markdown-only, matching Anthropic's skill guidance.
- **Why it matters:** `SKILL.md → guide.html → diagram.svg` bundles `guide.html` and drops `diagram.svg`. Because the referring page *did* ship, the missing image reads as a link-rewriter bug rather than a routing boundary, and before this code existed the drop was entirely silent.
- **Fix:** Link the target from a markdown file in the bundle, declare it under `skills.config.<name>.files`, or set `severity.LINK_FROM_NON_ROUTABLE_FILE` to ignore if the packaged link is meant to resolve outside the bundle.
- **Not this code:** if the HTML page's link target does not exist on disk at all, that is an author's broken link and reports as [`LINK_MISSING_TARGET`](#link_missing_target). This code fires only for a target that exists and simply had no markdown referrer.

### `LINK_DROPPED_BY_DEPTH`

- **Default:** `warning`
- **What:** Depth counts hops from `SKILL.md`: `SKILL.md`'s own links are depth 1, a link inside a depth-1 file is depth 2, and so on. This link was found deeper than the configured `linkFollowDepth`, so its target was not bundled and the packaged link points at nothing. A drop caused by an `excludeReferencesFromBundle` rule instead produces the sibling [`LINK_EXCLUDED_BY_PATTERN`](#link_excluded_by_pattern) (`info`).
- **Why it matters:** A depth-limited walk may silently omit content the skill author expected to be included. The agent gets a partial bundle without knowing it.
- **Fix:** Raise `linkFollowDepth`, bundle the file via `files` config, declare the drop intentional with `validation.allow`, or exclude via `excludeReferencesFromBundle.rules`.

### `LINK_EXCLUDED_BY_PATTERN`

- **Default:** `info`
- **What:** A reference matched one of this project's own `excludeReferencesFromBundle` rules, so the walker did not bundle its target.
- **Why it matters:** Nothing is wrong — you configured this. What was wrong is that the build said **nothing at all**, which made "why did this file not ship?" unanswerable from the report by the one component that knew the answer. The message names the patterns of the rule that matched, so with several rules configured you learn *which* one refused the reference rather than only that something did.
- **Why `info` and not `warning`:** every rule fires on every build by design, so a louder severity would put permanent noise on a correct configuration and train readers to skip the report. `info` keeps the receipt available to anyone looking and out of the way of anyone who is not — the same posture as [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact).
- **Compare [`LINK_DROPPED_BY_DEPTH`](#link_dropped_by_depth)** (a `warning`): that reports a drop caused by a *number* the author may not have meant to bind; this reports a drop caused by a *pattern* they wrote for exactly this file.
- **Fix:** No action needed if the exclusion is intended — the rule did exactly what it was configured to do. If the target should have shipped, narrow or remove the matching `excludeReferencesFromBundle` rule, or declare the file under `skills.config.<name>.files`. Set `severity.LINK_EXCLUDED_BY_PATTERN` to `ignore` to drop these from the report entirely.

### `PACKAGED_UNREFERENCED_FILE`

- **Default:** `error`
- **What:** File in the packaged output is not referenced from any packaged markdown **and** not declared as a `files:` dest.
- **Why it matters:** An orphan in the bundle is content an agent can never discover. The population left after the three exemptions below is narrow and real: a file the packager *itself* copied and then orphaned — the link rewriter left the referring href pointing somewhere else — which is why it stays an `error` and normally arrives paired with a [`PACKAGED_BROKEN_LINK`](#packaged_broken_link).
- **Three peer ways to not be an orphan:** reachable by a markdown link from `SKILL.md`; mentioned by path anywhere in packaged content (a code-block invocation is documentation); or **declared under `skills.config.<name>.files` as a `source`/`dest` pair**. Declaration is proof of intent on equal footing with documentation — you cannot forget a file you named twice in config — so a `files:` dest never fires this code, glob-expanded dests included.
- **Fix:** Add a markdown link or code-block mention in `SKILL.md` or a linked resource. A file consumed programmatically — a vendored engine, a generated schema, a data pack — belongs in `skills.config.<name>.files`; a declared dest is already exempt, so **do not restate it in `validation.allow`**. A hand-maintained waiver list that duplicates the `files:` map is a symptom, not a fix.

### `PACKAGED_REFERENCED_PATH_MISSING`

- **Default:** `warning`
- **What:** `SKILL.md` (or a bundled reference file) names a path under a bundled subdirectory — `scripts/`, `templates/`, `resources/`, `assets/`, `references/` — that is not present in the packaged output.
- **Why it matters:** The exact inverse of [`PACKAGED_UNREFERENCED_FILE`](#packaged_unreferenced_file). That code asks "is every shipped file mentioned?"; this one asks "is every mentioned path shipped?". Only this direction can see a **build drop** — a reference that is correct in the source repository whose target did not survive into the bundle. The source looks right, so neither human review nor an agent reading the source can catch it.
- **Why it is a warning and not an error:** Answering it requires extracting path tokens from prose and code rather than searching for a known filename, so a residual false-positive class is irreducible: a skill whose *subject* is skill authoring cites example paths it does not ship. Measured on **two** corpora, and both belong here: **3.8%** (2 misfires in 52 built skills) on a live adopter marketplace, and **10.4%** on a 632-skill installed corpus — the same shipped rule pair, a 2.7× spread. Neither corpus is privileged; quote both or say which you mean. Two filters do the work: literal paths only (no globs or `<placeholders>`), and the first segment must be a bundled subdirectory. The second filter is what earns the precision; without it the marketplace corpus misfires on 65.4% of skills (candidates alone) or 46.2% (candidates plus the literal test).
- **3.8%/10.4% are the rates that ship — do not quote 1.9%/8.9%.** A third rule that widens resolution to the whole plugin, so a reference to a plugin-root or sibling-skill file resolves rather than firing, measured 1.9% (marketplace) / 8.9% (install corpus) and **had no production caller**. The only lane that runs this check is the packager, which knows its own output directory and not the plugin the skill will eventually be installed into, and `vat build`'s plugin-wide lane takes the opposite stance on purpose — a skill is a self-contained portable unit, so a reference escaping its own directory is broken even when a sibling co-ships. That rule and its ~90-line resolution walk have been **deleted**, not merely left unwired: `complete` was always true, its truncated-search caveat could never ship, and its tests attributed coverage to a path production does not take.
- **Scope:** Built phase only. A `files:` config entry materialises `scripts/` at build time, so a source skill directory legitimately lacks the subdirectory its body references; running this at source phase flags every injected script.
- **Not covered here:** markdown links. [`PACKAGED_BROKEN_LINK`](#packaged_broken_link) already reports a link whose target is missing, at `error`. This code sees only the bare tokens the markdown parser did not claim — a path inside a code block, a code span, or prose.
- **Fix:** Ship the file, correct the path, or — if the token is illustrative rather than a real reference — reword it so it is not a bare bundled-subdirectory path. A file injected at build time belongs in `skills.config.<name>.files` as a `source`/`dest` pair.
- **Waiving one misfire without disabling the rule:** each finding carries the missing path as its `link`, and an `allow` glob matches **either** `location` **or** `link`. So waive the single path, not the file:

  ```yaml
  validation:
    allow:
      PACKAGED_REFERENCED_PATH_MISSING:
        - paths: ["resources/gates.md"]
          reason: "Illustrative path in a skill that teaches link syntax; not a real reference."
  ```

  A *different* missing path in that same document still fires. Waiving by `location` (`paths: ["**/some-skill/SKILL.md"]`) is the coarser choice and suppresses future real findings in that file — reach for it only when the whole document is illustrative. Prefer the `link` form for a second reason too: the missing path is skill-relative, so it is the same string wherever the finding is reported, while a `location` glob is tied to the spelling of one lane's paths. (This code is **built phase only** — it is emitted from `packageSkill` and nowhere else, so `vat skills validate` cannot produce it. An earlier version of this bullet told adopters to give one entry *both* the authored and packaged spellings because the two lanes report different paths; that advice belongs to codes that fire in both, and following it here earns an `ALLOW_UNUSED` for the spelling that can never match.)

### `PACKAGED_SIZE_EXCEEDS_API_LIMIT`

- **Default:** `warning`
- **What:** The packaged skill's files total **30 MiB (31,457,280 bytes) or more uncompressed**, the measured ceiling for a Skills API upload — the vendor documents it as "Total upload size must be under 30 MB (uncompressed)" and the API refuses over it with `413`.
- **Where the number lives:** `API_SKILL_MAX_UPLOAD_BYTES` in `packages/agent-skills/src/validators/packaged-size-limit.ts`, whose `@vendor-claim` says to re-measure rather than re-read. Nothing derives the prose from it, so a re-measurement has to update, by hand: that constant, this section, the `PACKAGED_SIZE_EXCEEDS_API_LIMIT` registry entry in `packages/schema/src/validation-codes.ts`, and the `vat-skill-review` skill's checklist item. The two `vat claude org skills` help texts interpolate the constant and need no edit.
- **Why it matters:** This is the only **byte** measurement in VAT's validators, and the gap it closes is structural rather than a matter of degree. The two checks whose names suggest they already cover it do not: [`SKILL_TOTAL_SIZE_LARGE`](#skill_total_size_large) counts **lines** of bundled markdown and [`SKILL_TOO_MANY_FILES`](#skill_too_many_files) counts **files**. The shape that actually blocks a publish is one large binary — which has no lines and is one file, so both are blind to it by construction. The measured instance is a 35.7 MB `.wasm` runtime bundled by three skills in one adopter marketplace: over the ceiling on its own, before a byte of markdown counts.
- **Unlike its neighbours, this threshold is not a VAT opinion.** `MAX_TOTAL_LINES` and `MAX_FILE_COUNT` are VAT-originated maintainability heuristics that Anthropic's own guidance counter-signals ("Bundle comprehensive resources … no context penalty until accessed"). 30 MB is the API's documented refusal. The finding names an external gate, and it is worth meeting at build time — where the author can still act — rather than at the end of an upload.
- **Why it is a warning and not an error:** the ceiling is **target-specific**. A bundle over it builds, publishes and installs perfectly well as a Claude Code plugin; it fails only on a Skills API upload, and VAT has no API publish target to condition the severity on yet. Promote it when that target exists.
- **This check and the uploader's pre-flight compare *differently*, on purpose.** The API's ceiling is **inclusive**, measured against the live API: a multipart request body of exactly 31,457,280 bytes returned `status: success`, and one byte more returned `413`. So `vat claude org skills install` refuses only a request **over** the ceiling — it weighs the body it is about to send, and must not refuse one the API would accept. This build-time check weighs **file bytes**, where per-part multipart framing (~156 bytes plus the filename, per file) is never zero: a bundle whose files total exactly the limit always becomes a request *larger* than the limit. Firing at the limit here is therefore correct rather than merely cautious. **File bytes `>=` refuse; request bytes `>` refuse** — do not "harmonise" them.
- **Binary, and measured rather than read.** The vendor writes "30 MB" without saying whether that is 10^6 or 2^20, and the two readings differ by 1.46 MB. VAT originally assumed decimal as the conservative choice; uploading against the live API disproved it. A 30,700,000-byte bundle — above the decimal ceiling — was **accepted**; 31,500,000 and 35,900,338 were both refused `413 Request exceeds the maximum size`. That brackets the ceiling to (30,700,000, 31,500,000], and 30 MiB = 31,457,280 is the only round value in the window, so that is what VAT uses. The decimal reading would warn on every bundle between 30.0 and 31.4 MB that the API would in fact accept.
- **This check counts FILE BYTES; the upload gate counts the REQUEST.** The API measures the whole HTTP request. At build time there is no request to measure — the per-part cost depends on the filename the *uploader* mints (`<declared-name>/<packaged-path>`, not the packaged path) and on which fields that endpoint sends, both decided at upload time. So this check weighs the bundle's files, and `vat claude org skills install` separately weighs the multipart body it is about to send. Framing is roughly **156 bytes + the filename length per file**, plus a 53-byte terminator — measured against the builder, not estimated. That is ~185 kB on a 1,000-file bundle, so the two numbers genuinely differ and each message names which it measured. VAT pads neither threshold: an invented safety margin is a number nobody can re-derive. The two comparisons are the ones stated two bullets above — file bytes `>=`, request bytes `>` — and *not* "both fire at the ceiling", which is what this line used to say. The measurement refutes it for the request lane: a body of exactly 31,457,280 bytes is accepted.
- **What is left out of the total.** The walk skips what the uploader never sends (the folders `evals/` and `node_modules/`, and any `.git` or `.DS_Store`, file or folder) and does not weigh a symbolic link, which the uploader refuses rather than follows. So `du -sb` on the packaged directory will report a larger figure than VAT does, and the difference is those entries. Anything the walk could not weigh at all is reported separately as [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable), which makes the measured total a lower bound.
- **Scope:** Built phase only. A `files:` entry materialises files at build time, so the bytes that ship are only knowable after the build; measuring the source directory answers a different question. The walk runs before the packaging step that writes `package.json`/marketplace manifests into the bundle, so those few hundred bytes are not counted; the `.zip`/`.tgz` artifacts are written *beside* the bundle and are not part of an upload at all.
- **Reading the message:** it leads with the largest files, not just the total. A bundle at this size has hundreds of files and the cause is nearly always one or two of them, so a bare total tells an author they have a problem without telling them where it is.
- **Fix:** Drop or externalise the largest files the message names — a runtime the skill can download, or that its host already provides, does not have to ship inside the skill. If this *one* skill is never published to the Skills API, waive that instance with a `validation.allow` entry naming the largest file the message reports, rather than turning the check off:

  ```yaml
  validation:
    allow:
      PACKAGED_SIZE_EXCEEDS_API_LIMIT:
        - paths: ["scripts/duckdb-eh.wasm"]
          reason: "Runtime this skill needs; never published to the Skills API."
  ```

  Each finding carries the largest file as its `link`, and an `allow` glob matches **either** `location` **or** `link` — which is what makes this expressible at all. The `location` is `.` (the bundle root) for *every* skill in a multi-skill build, so a glob written against it waives all of them or none. Two skills bundling the *same* oversized artifact do share one anchor, so one entry waives both; that is the right grain for the case this check was written for (one `.wasm`, three skills, one decision) but it is not per-skill precision.
- **The blunt fallback, and why it is the fallback.** `severity.PACKAGED_SIZE_EXCEEDS_API_LIMIT: ignore` is **project-wide**: an adopter with 40 skills, one of which legitimately bundles a 32 MB runtime it never publishes, would blind themselves on the other 39. Reach for it only when *no* skill in the project is API-published.

  ```yaml
  validation:
    severity:
      PACKAGED_SIZE_EXCEEDS_API_LIMIT: ignore
  ```
- **A companion finding says what could not be weighed.** The same walk emits [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable) (warning) for any entry whose bytes it could not establish — an unreadable directory, a `stat` that threw, any **symbolic link** (which the uploader refuses rather than follows, so no byte of its target can be sent), or another non-regular entry such as a device or a socket. Those bytes are not in the total, so the measured size is a **lower bound**; read a clean size result together with any `SCAN_PATH_UNREADABLE` findings from the same build.

### `MCP_TOOL_NAME_UNQUALIFIED`

- **Default:** `warning`
- **What:** A skill document tells an agent to call an MCP tool by its **bare name** in an inline code span, in a document whose **body prose** spells that same tool **fully-qualified** somewhere else — either as `mcp__<server>__<tool>` (the Claude Code form) or `ServerName:tool_name` (the API form).
- **Why it matters:** Anthropic's skill-authoring guidance is explicit — "Without the server prefix, Claude may fail to locate the tool, especially when multiple MCP servers are available." The shape that fires is a document that names `` `GitHub:create_issue` `` (or `` `mcp__plugin_github_github__get_me` ``) where it explains the tool, and then writes the bare `` `create_issue` `` in the step the agent copies — so the step an agent actually executes is the one that does not say which server to reach for.
- **Leading YAML frontmatter is stripped before the vocabulary is read**, so an `allowed-tools:` list of `mcp__…` names does **not** by itself make a bare name in the body a finding. That list is a manifest, not the document contradicting itself; the qualified spelling has to appear in the prose an agent reads. The stripping happens in the detector rather than at each call site, so the SKILL.md lane and the bundled-`.md` lane cannot disagree about it — they used to, and only the SKILL.md lane obeyed the rule its own comment asserted.
- **The document supplies its own vocabulary, which is what makes this checkable.** A bare snake_case identifier is not evidence of anything; `page_size` and `next_page_token` are everywhere in these documents. What makes one an MCP *tool name* is that the same document also writes it qualified. So the detector never guesses at whether a skill drives MCP — a document that does not has an empty vocabulary and cannot produce a finding. This was a manual `vat skill review` checklist line until 2026-09-06, held back on exactly that reservation ("a bare identifier in prose is only a defect when the skill actually drives MCP"); the self-vocabulary shape dissolves it rather than arguing with it.
- **Measured**, per [validation rule design](./validation-rule-design.md#the-bar-for-adding-a-new-rule). Population = documents spelling at least one MCP tool fully-qualified. Re-measured 2026-09-07 with the current detector, after the camelCase fix below:

  | Corpus | docs | population | firing | occurrences |
  |---|---|---|---|---|
  | the authoring project itself (`packages/**/*.md`, dist and `node_modules` excluded) | 206 | 3 | **0** | 0 |
  | installed skills (`SKILL.md` under `~/.claude/plugins`, `~/.claude/skills`) | 678 | 28 | 7 | 11 |

  All 11 occurrences were read: every one names a tool bare that the same document qualifies in its own prose. **Zero false positives.** The two adopter-marketplace rows an earlier version of this table carried are gone rather than restated — they were taken with regexes two generations old, and neither corpus was reachable to re-run.

  ⛔ **Every number this table used to carry was produced by a camelCase-blind matcher, which is why it had to be re-taken rather than restated.** A corpus measured by a matcher that cannot see a family of names has already excluded that family from its own *population* column, so a precision claim over it describes the blindness as much as the rule. A/B over the same files, HEAD's detector against the fixed one: the authoring-project population moves **2 → 3** (one document spells two camelCase tools the old matcher could not see at all), and the installed-skills row does not move by a single character — 28 / 7 / 11 both ways, with no vocabulary entry gained or lost. Installed skills are snake_case throughout, which is Anthropic's own convention and so exactly the population least able to expose the defect; read that row's stability as "this corpus could not have told you", not as "the defect was small". The corpus itself grew 677 → 678 `SKILL.md` between the two measurement dates, so the A/B above was run on the same 678 files to keep the delta a property of the detector rather than of the corpus.

  ⚠️ **Both rows above were taken by driving the detector directly, and for a while the shipped command could not reproduce them.** `collectUnqualifiedMcpToolIssues` had call sites only inside `validateSkillForPackaging`, which `vat audit` runs only when the skill sits under a governing `vibe-agent-toolkit.config.yaml`. Installed skills have none, so they took the config-free `validateSkill` lane and this code was structurally unreachable on the very corpus the row above measures: `vat audit --user` over that corpus emitted it **0** times. `validateSkill` now calls the detector too, and the command reproduces the row exactly — 7 documents, 11 occurrences. **When a rule's precision is measured by a probe, run the shipped command on the same corpus before quoting the number.**

  Re-run 2026-09-07 with the camelCase fix in the built `dist/`: **852 skills scanned**, and the same 11 occurrences over the same 7 `SKILL.md` documents, plus the 4 linked-file occurrences below — identical to the probe, occurrence for occurrence and line for line.

  The config-free lane also scans **linked** files, matching the packaging lane's per-bundled-file call. That adds 4 occurrences in 1 document (→ 8 documents, 15 occurrences) — a referenced resource file that qualifies `sharepoint_search` once and then names it bare three times. All four are true under the rule, but one is a section *heading* rather than a step an agent copies, and this is the only linked-file sample the corpus offers: treat linked-file precision as **n=1**, not as covered by the table above.

  The frontmatter-including detector reports 19 occurrences over the same 678 documents. The extra 8 are four copies of one skill naming `create_repository` and `create_branch` bare, whose only qualified spelling is its `allowed-tools:` frontmatter. Those 8 **were shipped**: this paragraph used to say the SKILL.md lane "has always passed a frontmatter-stripped slice", and it does not — `parseFileCached(...).content` is the raw file, frontmatter and all. The 19 → 11 delta is a real behaviour change the detector made, not a correction to a probe.

  The authoring-project row is the one that earned its place: it caught two false-vocabulary sources (`node:child_process`, and OAuth scope strings such as `whiteboard:read:list_whiteboards`) that were invisible on both adopter corpora, and requiring the server half to be spelled the way Anthropic's own `GitHub:` / `BigQuery:` examples spell one — **uppercase first, no underscore** — removed them. That spelling rule was tightened from "an uppercase letter anywhere" after a reviewer flagged the looser form, and the tightening was measured cost-free: over 884 documents (the 206 + 678 above) the loose rule accepted exactly three distinct server halves — `GitHub`, `BigQuery`, and the guidance template's own literal `ServerName` — all three of which the strict rule accepts too. Be clear about what it does **not** buy: a prose `Note:this_is_fine` satisfies the strict rule as well, so this is a narrowing toward the documented spelling rather than a fix for that class. No cheap predicate separates a prose `Word:token` from a genuine `Server:tool`; what keeps it rare is that the pattern admits no whitespace after the colon, which rules out prose, YAML and JSON alike.
- **Hyphens count, on both halves.** A server or tool name may contain `-`. Before that was true, `mcp__claude-in-chrome__browser_batch` matched nothing at all (so a document driving MCP solely through a hyphenated server had an empty vocabulary and could produce no finding, true ones included), and a hyphenated tool truncated at the hyphen — `…__query-docs` seeded the vocabulary with `query`, which then fired on ordinary prose.
- **camelCase tool names were INVISIBLE, on both spellings — and that was the detector's own defect.** Both tool captures used to end on `\b`. When the character after the captured run is an uppercase letter, both sides of that position are word characters, so `\b` fails; the engine then gives the lowercase class back one character at a time and every interior position is word-on-word too, so the **whole match is abandoned**. `mcp__linear__createIssue` produced nothing — not `create`, nothing — and so did `GitHub:createIssue` and `mcp__x__get_userInfo`. A document that spelled a camelCase tool qualified once and bare afterwards therefore had an **empty vocabulary and reported nothing**, which is precisely the defect this code exists to report. camelCase is the ordinary spelling for TypeScript-authored MCP servers, so this was the common case rather than a corner; the hyphen family survived only because `-` is a non-word character, which is exactly why `foo-Bar` had a fixture and `fooBar` had none. The capture now ends on `(?![\w-])` — "not followed by a name character", which cannot be satisfied by giving characters back — and the **multi-segment gate counts a camelCase hump as a segment boundary**, without which the regex fix would have been inert: `createIssue` carries neither `_` nor `-`, so a gate written as "contains a separator" refuses every camelCase name and leaves the vocabulary empty exactly as `\b` did.
- **Why it is a warning and not an error:** with a single MCP server mounted the bare name usually still resolves, so the skill is degraded rather than broken. The vendor's own wording is conditional for the same reason.
- **Only code spans count.** An agent copies what is inside backticks; the same word in running prose is discussion.
- **A line that already qualifies the tool is exempt, per match.** A gloss ("`` `get_me` `` — that is `` `GitHub:get_me` ``") and a bare-to-qualified **mapping table** are the very thing this code asks authors to write, so they are not reported and need no waiver. The exemption is per match, not per line: a line that qualifies tool A while naming tool B bare is exactly the defect, and a per-line skip dropped it without a trace.
- **Fix:** Write the tool fully-qualified everywhere the skill tells an agent to call it — `ServerName:tool_name` for the API, or the `mcp__<server>__<tool>` form Claude Code uses. If one occurrence is genuinely deliberate — a deliberate availability probe that names the tool the way the host lists it, say — waive that identifier rather than the document with a `validation.allow` entry whose `paths` name the tool, since each finding carries the bare tool name as its `link`:

  ```yaml
  validation:
    allow:
      MCP_TOOL_NAME_UNQUALIFIED:
        - paths: ["get_me"]
          reason: "Named bare in the availability-probe step on purpose; the qualified form is three lines above."
  ```

  A different bare tool name in the same document still fires.

### `PACKAGED_AGENT_INSTRUCTION_FILE`

- **Default:** `warning`
- **What:** A repo-internal agent-instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`) is **present in the tree being scanned** — a packaged skill directory, an installed plugin, or a plugin source directory.
- **Why it matters:** [`LINK_TO_AGENT_INSTRUCTION_FILE`](#link_to_agent_instruction_file) covers the *reference* and keeps the file out of the bundle. It cannot cover the other routes in, and a published bundle carrying your repo's internal instructions is harmless to run but leaks how your team works. This detector reads the scanned tree directly, so it is blind to *how* the file arrived — which is the point: it is the backstop that does not need to enumerate the routes.
- **Read it against the lane that emitted it — SOURCE and DIST are different claims.** The detector runs over whichever tree it is handed, and two lanes hand it different things:
  - **Distributed trees** — a built skill bundle (`vat verify`'s `packaged-content` phase and `vat audit <bundle>`) or an **installed** third-party plugin under `~/.claude/plugins` (`vat audit`). Here the file demonstrably shipped: it is sitting in the artifact. This is the dominant audited population, and it usually has no VAT config and no `files:` entry at all — nothing was "declared", the file simply travelled with someone's publish.
  - **A plugin `source:` directory in your own repo** (`vat audit`, before a build). Here the finding is an observation about the *source*, not a prediction about what ships: `vat build` excludes agent-instruction files from the plugin tree-copy and from `files:` **globs** (see [never-packaged files](./guides/skill-files-and-routing.md#never-packaged-files-globs-only)), so the file does **not** reach the built tree by either route. Only an **explicit** `files:` entry naming it (`source: docs/CLAUDE.md`) still ships it, and naming it is the instruction to do so. Do not delete a useful repo-internal doc to satisfy this warning — check the built output first (`vat verify`), and if the file is not there, the source-side finding is informational.
- **Which verbs actually emit it — measured, not inferred.** `vat audit` and `vat verify` are the two live producers.
  - `vat validate` emits **none of these**. Its surfaces are resources, their checks and skills; none walks a plugin `source:` tree (the `checks` phase, added since, runs SQL over the projection and carries no such detector). Measured 2026-08-02 against a fixture whose plugin `source:` directory held three agent-instruction files: `vat audit .` reported 3 × `PACKAGED_AGENT_INSTRUCTION_FILE`, while `vat validate` returned `status: ok` with 0 errors / 0 warnings / 0 info. If you want this class of finding before a build, run `vat audit`.
  - `vat skills build` runs the same detector over each bundle it writes, but **no configuration is currently known to reach it**: every route into a skill bundle is closed upstream. Link traversal refuses these basenames unless an explicit `files:` entry declares them (and a declared dest is then exempt here by design); a `files:` **glob** drops them as never-packaged; the plugin tree-copy excludes them; and a `CLAUDE.md` merely sitting beside a `SKILL.md` is never copied at all. The call stays in place as a backstop against a future route, so a finding from the build lane is a real one — just do not expect the build to be the lane that first tells you.
- **An explicit `files:` entry suppresses this finding wherever the config is knowable.** Naming a `source`/`dest` pair is an unambiguous instruction to ship that exact file, so `vat skills build` and `vat verify` do not report the dest at all — reporting it fired this warning on precisely the config documented as the escape hatch, with a remedy ("remove the file") that told the author to undo what config had sanctioned. A **glob** match never earns the suppression, for the same reason it never earns the exemption: a glob is a net, not a declaration. `vat audit <path>` still reports it, because that lane resolves a subject by PATH and a built bundle's path is not its source skill's declared path — there is no config block it can read intent from. If audit alone flags a dest you declared, check `vat verify`: silence there is the authoritative answer.
- **Which trees `vat audit` crawls, and which it leaves alone.** Audit crawls a skill directory only when it is a **distributed tree**, decided from where the `SKILL.md` actually lives:
  - **Inside a Claude install root** (`plugins/`, `skills/`, `marketplaces/` under `$CLAUDE_CONFIG_DIR` or `~/.claude`) — an installed skill or plugin. This clause outranks the git one below, because Claude Code installs marketplaces by `git clone`: an installed tree's files are *tracked source*, of somebody else's repository, and for a git-distributed plugin tracked source is exactly what ships.

    <!-- @vendor-claim reviewed=2026-08-02 verify=Install a marketplace with /plugin marketplace add and confirm the tree under ~/.claude/plugins/marketplaces/<name> is a git working copy (has .git, `git -C <dir> status` succeeds, plugin files are tracked). If Claude Code stops cloning — e.g. switches to tarball extraction — the install-root clause no longer needs to outrank the git test and this ordering should be revisited. -->

  - **Otherwise, when the `SKILL.md` is not git-visible source** — it is gitignored (a built `dist/` bundle) or lies outside any git repository (an unpacked tarball, a third-party bundle).

  Everything else is repository source and is deliberately never flagged: a skill that is tracked, **or untracked-but-not-ignored** (written and not yet committed — authoring in progress is not a distribution artifact). This is not a `dist/` path heuristic; there is none.

  It is also **not** the project's config. "The project does not declare this skill" was the original discriminator and it was wrong in both of the ways a repository can fail to declare one: a repo that has not adopted VAT has no config at all, and an adopting repo's `include` globs never enumerate its drafts, vendored copies and fixtures. Both are ordinary source, and `vat audit` on a fresh repo — the first command a new user runs — greeted them with a warning about guidance that ships nowhere. The config does not gate whether the question is *asked*, either: a skill the project declares is classified exactly like one it does not, so adding a `vibe-agent-toolkit.config.yaml` to a dotfiles repo does not remove findings from skills installed under `~/.claude`.

  When the tree is inside a git repository but git cannot be consulted at all — no `git` on `PATH`, or a corrupt or unreadable `.git` — no classification is possible and the run says so via [`TREE_PROVENANCE_INDETERMINATE`](#tree_provenance_indeterminate) rather than defaulting to silence.

  Inside a plugin, the plugin-wide crawl owns the whole subtree, so a nested skill's file is reported once, not twice. The plugin lane is independent of the classification above, which is why a **plugin `source:` directory in your own repo** still reports (see the bullet above for how to read that finding).
- **Why this is a `warning`, not an `error`:** unlike the link case, nothing mis-resolves and nothing is broken — the bundle works. Per [validation rule design](./validation-rule-design.md#default-severity-posture), `error` is reserved for a skill that cannot function as written. This is a hygiene observation, so it reports and does not block. There is also a real legitimate case: a plugin that **scaffolds** a repository ships a `CLAUDE.md` *template* on purpose (Anthropic's own `dataverse` plugin does this at `templates/CLAUDE.md`, placeholders and all). VAT does not try to tell a scaffold from a stray file by directory name — a `templates/` heuristic would be wrong in both directions — so the intentional case declares itself via the severity override below.

  <!-- @vendor-claim reviewed=2026-08-02 verify=Confirm the scaffold-template case still exists in the wild: install the official Anthropic marketplace and check that dataverse still ships templates/CLAUDE.md (placeholders and all). If no reviewed plugin ships a deliberate template any more, the "legitimate case" argument for keeping this a warning has lost its example and the severity should be re-argued, not just reworded. -->

- **Observed rate (an observation, not a constant):** `vat audit --user` on one real install reported **7 distinct agent-instruction files across 628 audited skills** (~1%), of which 1 was the intentional scaffold above. First measured 2026-08-01 and re-measured unchanged 2026-08-02. Low enough to be a signal rather than noise, which is why it ships on by default rather than behind a flag. Re-measure before citing this rate as evidence for a severity change — it describes one machine's plugin set on those dates, not the ecosystem.
- **Fix:** In a distributed tree (a built bundle or an installed plugin), remove the file or move it outside the packaged directory — repo-root `CLAUDE.md` files are never in a plugin `source:` dir and never trigger this. In a repo source tree, first confirm whether it actually ships: the build already excludes it unless an explicit `files:` entry names it, and if it does not ship there is nothing to delete. If it must ship — a scaffolding template is the legitimate case — set `severity.PACKAGED_AGENT_INSTRUCTION_FILE` to `ignore` so the exception is recorded in config rather than carried in your head.

### `TREE_PROVENANCE_INDETERMINATE`

- **Default:** `warning`
- **What:** `vat audit` could not decide whether a scanned skill tree is repository source or a distributed artifact, because `git` could not be consulted — no `git` on `PATH`, or a `.git` directory that is corrupt or unreadable. Agent-instruction files found in the tree were left unclassified instead of being silently accepted.
- **Why it matters:** [`PACKAGED_AGENT_INSTRUCTION_FILE`](#packaged_agent_instruction_file)'s audit lane only reports files in a **distributed** tree, and everything that is not an install root is decided from git. Every git failure returns the same "I don't know", which used to collapse into "not ignored" ⇒ source ⇒ silence: the detector switched itself off, the run still said `status: ok`, and nothing anywhere said why. One finding became zero without a trace. That direction is unacceptable for a detector about what left your repository, so the missing answer is now reported as a missing answer.
- **Why not just assume "distributed"?** Because that manufactures a claim about the artifact — *this file shipped to consumers* — that nothing observed, and its remediation ("remove the file") is wrong advice for the ordinary source tree in a container that happens to have no git. This code makes a claim only about the tool's own capability, which is the part actually observed.
- **When it is emitted:** once per scanned skill tree, and only when the tree actually contains agent-instruction files. With none present nothing was left unclassified, and healthy git would have produced silence too — so a clean repository in a git-less environment stays quiet.
- **Why this is a `warning`, not an `info`:** it stands in for a `warning`, and a CI gate that counts warnings must not be zeroable by breaking git.
- **Fix:** Make `git` runnable for this tree — install it, put it on `PATH`, or repair the repository whose `.git` directory could not be read — then re-run the audit. Set `severity.TREE_PROVENANCE_INDETERMINATE` to `ignore` if this environment deliberately has no git and the unclassified files are known to be repository source.

### `SCAN_PATH_UNREADABLE`

- **Default:** `warning`
- **What:** A path the command had to read could not be read (`EACCES`, a vanished mount, a permissions quirk), so it was not scanned. **Both halves count**: a *directory* the scan could not enter, and a *file* it could not open. The finding names the path and the operating system's own message. `vat audit` reports it once for each skill, plugin or marketplace that needs the path, and once for the run when no skill or plugin says so. Every readable sibling is still scanned and every finding already collected is still reported.
- **Second producer: the packaged-size walk** behind [`PACKAGED_SIZE_EXCEEDS_API_LIMIT`](#packaged_size_exceeds_api_limit). Any entry whose bytes it cannot establish — `readdir` threw, `stat` threw, the entry is a **symbolic link** of any kind (the uploader refuses one rather than following it), or it is otherwise not a regular file (a device, a socket) — gets one finding here instead of being summed as **zero**, and the message says the measured packaged size is a **lower bound**. That direction of error is the dangerous one: a `stat` failure on the 35.7 MB `.wasm` took a bundle's total from ~36 MB to ~2 MB, the build reported no warnings, and the upload ate a `413` eleven seconds later. Nothing else stats those bytes, so a silent zero there is a silent zero everywhere.
- **Third producer: `vat audit settings --show-paths`**, for a settings path whose existence or readability the probe could not determine (a permission error on a parent directory) — that path was not checked, which is not the same answer as "absent".
- **Fourth producer: the plugin, marketplace and registry validators**, for a `plugin.json`, `marketplace.json` or registry file that exists but that the operating system would not read (`EACCES`, `EISDIR`, …). Before, the read and the JSON parse shared one `try`, so the refusal was reported as `*_INVALID_JSON` with the fix "fix the JSON syntax". The detail names the errno only; the rest of that manifest's checks did not run. **The publish gates do not stop at the warning:** `vat claude marketplace validate`, and `vat verify` through it, mark that plugin's row `manifestRead: false` and add it to their [`RESOURCE_CHECK_BROKEN`](#resource_check_broken) finding (error, exit 1, not downgradable) — a gate over the author's own build never passes a manifest it could not read. The same two gates treat a plugin skill the same way: a `skills/` directory the OS will not list, or a skill directory or `SKILL.md` it will not stat or read, is a `SCAN_PATH_UNREADABLE` warning at that path plus the `RESOURCE_CHECK_BROKEN` finding naming it (exit 1) — before, the bare read escaped as `INTERNAL_ERROR` (exit 2). `vat audit` keeps the warning alone.
- **Fifth producer: `vat audit`, for a path a skill's `files:` source or `--warn-unreferenced-files` needs and cannot read.** Each skill that needs the path has its own finding, at its own severity: two skills that share it give two, and one skill never has it twice. The directory walk's own finding for that path, at the project's severity, is dropped when a skill or a plugin has one at least as severe; when every one of them rates it lower, both are reported, and the more severe one decides the exit code. The rest of the skill is still checked; of the `files:` source, what lies beneath the refused directory is not, which is all of it when that is the directory the pattern starts from. `--exclude` over the path drops the finding, and never the skill, also when the path lies outside what is audited: write the pattern from the audited directory (`../dist/**`; `**` alone does not climb out of it). For a `files:` pattern the fix is to make the path readable, or to narrow the pattern: `severity.SCAN_PATH_UNREADABLE: ignore` hides the finding in `vat audit` only. When only a skill's own configuration ignores the code, the directory walk's own finding stays. Every command that judges or builds the skill for release stops there instead (exit 2), because the skill would ship without files the pattern names: `vat skills validate`, `vat skills build`, `vat build`, `vat claude plugin build`, `vat validate`, `vat verify` and `vat skill review`.
- **Sixth producer: `vat audit`, for a symbolic link it did not follow.** The scan follows no link where git does not list the files for it: outside a repository, with `--include-artifacts`, and in a directory git ignores. There a link with the name of a `SKILL.md`, a registry file or a `.claude-plugin/`, or in one, has a finding, unless what it leads to was audited. So has such a file, in a repository or out of it, that is a link VAT will not follow to its end (a chain of too many links, or one that leads to a network path), at the link where the chain is entered. A linked *directory* that the scan does not enter has none, wherever it leads: a skill directory that is a link is audited with the plugin that holds it, or by the path it leads to. Leave a link out with `--exclude`.
- **Why it matters:** One unreadable path used to abort the **entire** `vat audit` run — `status: error`, exit code 2, and **zero findings**, including the ones already collected from readable siblings. A single root-owned or quarantined entry under `~/.claude/plugins` killed the flagship `vat audit --user` invocation outright. `vat audit` is a bulk linter over trees it does not own, so an entry it cannot read is an ordinary condition rather than an exceptional one, and the scan must degrade rather than destroy the work it has already done.
- **Files matter as much as directories.** Under `~/.claude/plugins` — populated by `sudo` installs and macOS quarantine — a root-owned `SKILL.md` is at least as likely as a root-owned directory, and it produced exactly the same total failure. Guarding only the directory walk would have left the flagship scenario broken while appearing fixed.
- **Why not silence:** a scan that reports `success` while having skipped part of the tree is the same failure shape as a detector that silently disables itself — the report would be *reassuring* precisely where it is least informed. The same stance as [`TREE_PROVENANCE_INDETERMINATE`](#tree_provenance_indeterminate): a missing answer is reported as a missing answer.
- **Only filesystem errors degrade.** The guard fires on access errnos (`EACCES`, `EPERM`, `ENOENT`, `ELOOP`, …); anything else — a defect in VAT's own validators — is rethrown and still fails the run. Converting a real bug into a `warning` about the file it happened on would make the tool quietest exactly when it is most wrong. `ENOENT` is included deliberately: a bulk scan races real filesystems, and an entry listed by `readdir` can be gone by the time it is opened.
- **Scoped to the path that caused it.** The finding replaces only what that path would have contributed; the walk continues through its siblings and its parent's remaining entries. A skill beside the unreadable path is validated exactly as if it were not there.
- **Where it points:** the **unreadable path**, relative to the scan root. The OS message (which names the errno and the syscall — useful for telling a permissions problem from a vanished mount) is carried in the finding's detail rather than being the run's only output.
- **Why this is a `warning`, not an `error`:** the findings that *did* come back are trustworthy, and an unreadable path is usually a fact about the environment rather than a defect in the audited tree — failing CI over someone's file permissions would make the flagship invocation unusable. It is louder than `info` because your scan genuinely did not cover everything you asked it to.
- **Fix:** Make the path readable — check its permissions and ownership — then re-run. To drop it deliberately instead, the lever depends on the verb: `vat audit` takes `--exclude`; a verb that reads a project config honours `severity.SCAN_PATH_UNREADABLE: ignore`, **but only inside a project whose config VAT can find** — that qualifier is load-bearing: severity overrides are read from a `vibe-agent-toolkit.config.yaml` at or above the scan path, and there is normally none above `~/.claude/plugins`, so for `vat audit --user` the working lever is `--exclude`, not the override. The listing `vat skills list` takes no `--exclude` and loads no config: there the finding is only the receipt that the list is a floor.

### `FILES_GLOB_DROPPED_NEVER_PACKAGED`

- **Default:** `warning`
- **What:** A **glob** `files:` entry matched a file VAT never packages into a skill bundle — an agent-instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`) or a navigation file (`README.md`, `index.md`) — so the file was dropped and did not ship. One finding per dropped file.
- **Why it matters:** A glob is a net, not a declaration: it never named the file it caught, so it does not get to launder the exemption an explicit declaration earns (see [never-packaged files](./guides/skill-files-and-routing.md#never-packaged-files-globs-only)). But a file silently vanishing between "the config matched it" and "the bundle shipped" is exactly the class of thing a build must say out loud — otherwise the machine-readable report says `warnings: 0` for a build that shipped less than the config asked for, and an author who expected their glob to carry a `README.md` has no thread to pull. This code is that receipt.
- **Reported before a build, not only during one.** `vat skills validate` and `vat audit` expand the same globs the packager expands — the same code path, so the two lanes cannot disagree about what ships — and report the same drops without writing anything. This code covers the case where the entry still ships *something*. The two ways an entry can end up shipping nothing are separate findings with their own severities, because they have separate causes and separate remedies: [`FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED`](#files_glob_matched_only_never_packaged) (`warning` — it matched, and every match was refused) and [`FILES_GLOB_MATCHED_NOTHING`](#files_glob_matched_nothing) (`info` — it matched nothing, and the artifact may simply not have been built yet). At copy time both are hard errors, with distinct messages, because the build has run and both states are then real.
- **Where it points:** the **source file** that was refused, project-relative — the one path in this finding you can actually open. The would-be `dest` is deliberately not used as the location: nothing was written there, so it names a path that exists in no tree, and putting it in a `location` field made one issue list speak two coordinate systems at once. The glob pattern is still in the message, because it answers the second question: which entry caught this?
- **Why this is a `warning`, not an `error`:** the build produced the correct artifact and needs no edit — the drop is policy working as designed. It is louder than `info` because the delta between "what I declared" and "what shipped" is something an author should see once and then either accept or act on.
- **Related:** if a packaged document *links* the dropped file, that link now resolves to nothing and is reported as [`PACKAGED_BROKEN_LINK`](#packaged_broken_link) with a remediation naming this cause specifically — the build fails, correctly, because the shipped bundle has a dead link.
- **Fix:** None required if the drop is intended. To ship that specific file deliberately, add an explicit `files:` entry naming it (`source: <path>`); to stop matching it at all, narrow the glob.

### `FILES_GLOB_SKIPPED_NON_REGULAR_FILE`

- **Default:** `warning`
- **What:** A **glob** `files:` entry matched a path that is not a regular file — a symlink pointing at a **directory**, a dangling symlink, a FIFO, a socket, or a device node. It cannot be packaged into a bundle, so it was skipped and did not ship. One finding per skipped path, from the pre-build gates (`vat skills validate`, `vat audit`) and from `vat skills build` alike.
- **Why it matters:** This used to be a **hard build failure with no attribution**. `copyFile` on a directory symlink throws a raw `ENOTSUP`, which escaped as the build's entire explanation — naming neither the `files:` entry that caused it nor the offending path — and on macOS the errno string renders as *"operation not supported on socket"*, which actively misdescribes the object. The diagnosis cost was high relative to a trivial cause. Now the entry ships everything else and the skip is a named finding.
- **Why `nodir: true` does not already cover this.** The glob expansion passes `nodir: true`, and a plain **directory** is correctly excluded by it. But that option filters on what `glob` itself stat'd, and `glob` does not follow symlinks — so a link pointing at a directory is never a directory *to it* and arrives in the match list as an ordinary file.
- **A symlink to a FILE is not affected.** It is still copied by content, which is reasonable and widely relied on. The check asks "does this resolve to a regular file, without throwing", not "is this a symlink" — so the legitimate case survives while directory links, dangling links, FIFOs, sockets and device nodes are all caught by one predicate.

  This is deliberately *not* the rule `vat claude org skills install` applies, and the two are not in conflict. Here an author names a source file in their own repository and the copy lands in the bundle as a real file, so no link ever ships. There, an operator points the uploader at a directory that may have come from anywhere — a `tar` extraction, an untrusted clone — and reading through a link would publish whatever it points at into a shared workspace under an innocuous in-bundle name. Same object, different trust in where it came from.
- **This code is about the TYPE of the match, not about permissions.** A regular file that simply cannot be *read* is not skipped and does not get this code: it is something the author declared and expects in the bundle, so shipping silently without it would change the artifact behind their back. That case fails the build instead — but with a message naming the `files:` entry, the path, and the remedy, rather than the bare `EACCES` that made this class of failure expensive to diagnose. Readability is deliberately *not* asserted up front, because a permission can change between the check and the copy; checking there would only move the race.
- **Orthogonal to the never-package verdicts.** [`FILES_GLOB_DROPPED_NEVER_PACKAGED`](#files_glob_dropped_never_packaged), [`FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED`](#files_glob_matched_only_never_packaged) and [`FILES_GLOB_MATCHED_NOTHING`](#files_glob_matched_nothing) partition an entry by what the never-package **policy** decided about its matches; this code is about what the matched object physically **is**. An entry can therefore carry this finding *and* still ship normally — it is not a failure verdict. When a glob matches *only* non-files, `vat skills build` raises its own distinct error rather than claiming the never-package list refused them, because that would name the wrong cause and its remedy would not work.
- **Where it points:** the **source path** that was skipped, project-relative — the one path in this finding you can open. The glob pattern is named in the message, so you can tell which entry caught it. Same anchoring rule as [`FILES_GLOB_DROPPED_NEVER_PACKAGED`](#files_glob_dropped_never_packaged), and shared code emits both so the two cannot drift.
- **Why this is a `warning`, not an `error`:** the entry still ships every regular file it matched, so this is a partial result rather than a failed one — the same grading logic as a never-package drop. It is louder than `info` because, unlike a policy drop, nothing about a glob's design makes catching a device node an expected outcome.
- **Known gap: when a glob matches *only* non-files, the pre-build gates under-report.** They emit one of these `warning`s per match — accurate about each match, but silent about the entry as a whole, which now ships nothing and which `vat skills build` fails on outright. The sibling verdicts each have a code that predicts their build failure; this population does not, so `vat skills validate` can pass an entry the very next command dies on. Closing it needs a code of its own (an entry that matched only unpackageable objects is a distinct cause from one the never-package list refused, and inherits neither remedy), which is why it is recorded here rather than folded into an existing code.
- **Fix:** Point the glob at regular files, or narrow it so it stops matching this path. To ship the contents a directory symlink targets, name the real directory in a glob of its own (`source: <real-dir>/**/*`) — a link cannot be packaged as one file. Set `severity.FILES_GLOB_SKIPPED_NON_REGULAR_FILE` to `ignore` if the skip is expected.

### `FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED`

- **Default:** `warning`
- **What:** A **glob** `files:` entry matched files, and the never-package list refused **every** one of them — so the entry ships nothing at all. One finding per entry, naming the pattern and every refused file. Reported by the pre-build gates (`vat skills validate`, `vat audit`).
- **Why it matters:** `vat skills build` has a *second*, distinct hard error for this case — *"matched N file(s) … but all of them are never packaged"* — deliberately **not** "has your build run?", because here the build has run and the directory is populated. The pre-build gates emitted only the per-file [drops](#files_glob_dropped_never_packaged) for such an entry: the harmless half of the finding (a glob is a net) with nothing said about the entry being fatal. That is the same silence the [zero-match code](#files_glob_matched_nothing) closes, wearing different clothes.
- **One finding per entry, and it replaces the per-file drops.** The build raises one error listing every refused file rather than N receipts, and this mirrors it: reporting both would name a single defect twice, at two granularities. The refused file names are in this issue's message, in the same source coordinates the drop findings use.
- **The escape hatch does not rescue this entry.** An explicit `files:` entry naming one of the refused files ships *that file* — but the glob entry's own surviving set is still empty, so `vat skills build` still fails on it. This finding is therefore **not** filtered by what other entries ship; filtering it would predict a green build that fails.
- **Why this is a `warning`, not an `error`:** a pre-build tree can be a *partial* artifact as easily as an absent one — a stale `dist/` holding only a `README.md` is the same phenomenon that makes the zero-match `info` — so blocking CI here can be wrong. It is louder than `info` because, unlike an empty directory, a directory containing **only** never-packaged files is not the ordinary pre-build state.
- **Where it points:** the glob's **static base** — the directory the pattern expands under, project-relative. The finding is about the entry, not about any one file.
- **Fix:** Name the file you intend to ship in an explicit (non-glob) `files:` entry (`source: <path>`), or point the glob at a directory that holds files which can be packaged. **Widening the glob does not help** — the never-package filter matches on *basename* and applies at any width, so a wider pattern clears the error while still shipping none of these files. Set `severity.FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED` to `ignore` if the entry is deliberately inert.

### `FILES_GLOB_MATCHED_NOTHING`

- **Default:** `info`
- **What:** A **glob** `files:` entry currently expands to zero files. One finding per entry, reported by the pre-build gates only (`vat skills validate`, `vat audit`) — naming the pattern and the directory it expands under.
- **Why it matters:** `vat skills build` treats a glob that matches nothing as a hard error (*"files: source '…' (glob) matched no files under … — has your build run?"*). The pre-build gates are what adopters and their CI run *before* that build, and on this exact input they used to report `success` with zero findings — while dutifully reporting the never-package [drop](#files_glob_dropped_never_packaged), which is harmless by design. The gate reported the harmless case and stayed silent about the fatal one. This code ends that asymmetry.
- **Why this is `info`, not an error or a warning:** matching nothing *before* the artifact exists is the expected state, not a defect — a glob over an unbuilt `dist/` is exactly what a pre-build gate should see, and failing CI for it would make the gate unusable in the ordinary lifecycle. `info` keeps that judgement and still tells you the next command will fail. If your pipeline builds the artifact before `vat skills build` runs, this finding is pure information; if it does not, it is the earliest warning you can get.
- **Not the same as "everything it matched was dropped."** A glob that matched files and had every match refused by the never-package list has *matched*: that is [`FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED`](#files_glob_matched_only_never_packaged), a `warning` with a different remedy — "produce the artifact first" is useless advice for a directory that is already populated. Only a genuinely empty expansion reaches this code. The three verdicts (partial drop / nothing shippable / nothing matched) are mutually exclusive per entry, so one entry never gets two findings naming two causes.
- **Where it points:** the glob's **static base** — the directory the pattern expands under, project-relative. There is no file to open: that is the finding.
- **Fix:** None required if the pattern points at a build artifact your project produces before `vat skills build` runs. Otherwise the pattern is wrong: check it against the project root (a `files:` source resolves relative to the project root, not to the skill directory), correct it, or drop the entry. Set `severity.FILES_GLOB_MATCHED_NOTHING` to `ignore` to silence it everywhere.

### `PACKAGED_TEST_INPUT`

- **Default:** `warning`
- **What:** A **link** (from `SKILL.md` or any bundled resource) or a **`files:` entry** pointed into the skill's declared test input (`skills.config.<name>.test.evals`) and its target was **not** packaged. One receipt per dropped target, from every lane that models the bundle — `vat skills validate`, `vat skills build`, and the plugin build all emit it for the same target at the same location.
- **Why it matters:** An eval suite holds the `expected_output` / `expectations` **answer key** for the tasks the skill is graded on. Shipping it harms twice: plugin consumers download test input they have no use for, and — because `vat skill test` stages the built artifact — an executor under test can read its own answer key and grade as a PASS while demonstrating nothing. That failure is silent and it makes evals pass *more*, so it improves the report while destroying the signal.
- **Why this is a `warning`, not an `error`:** declaring a path under `test.evals` **is** the instruction not to package it, so VAT excludes it automatically — links into it are dropped from the bundle, and matching `files:` entries are skipped. Nothing is broken and no config edit is required; the build produces the correct artifact either way. This code exists only so a dropped link or a `files:` entry that silently did nothing is not mistaken for one that worked.
- **What happens to the link:** the target is not packaged, so the link is **rewritten away** — `[the suite](evals/evals.json)` ships as the bare text `the suite`. That is deliberate (a dead relative link in a published skill is worse), and this receipt is what makes it visible. VAT does not report it through the ordinary pattern-exclusion channel, which is silent by design: an `excludeReferencesFromBundle` rule is intent the author declared, whereas this exclusion is VAT's own policy applied to an author who declared an *eval suite*, not a link-stripping rule.
- **Fix:** None required. Remove the link or the `files:` entry to silence the warning, or move the target out of the `test.evals` directory if it is genuinely a shipped resource.
- **But a link TO the dropped `dest` is a separate, real error.** This code is a *receipt* for one skipped copy; it is not a blanket "everything about this entry is fine." If `SKILL.md` (or any bundled resource) links the `dest` that entry would have produced, that link points at a file the build will never write — so it is reported as a broken link (`LINK_MISSING_TARGET` in the skills lanes, `LINK_BROKEN_FILE` in `vat resources validate`) alongside this receipt, and the build fails. It is **not** downgraded to [`LINK_DEFERRED_ARTIFACT`](#link_deferred_artifact): that downgrade means "a build step will materialize this," and here VAT has already decided not to. All three lanes (`vat skills validate`, `vat resources validate`, `vat skills build` / the plugin build) agree on this. **Fix:** stop linking the dest, or move the source out of the `test.evals` directory so the entry is actually packaged.

### `PACKAGED_BROKEN_LINK`

- **Default:** `error`
- **What:** Link in the packaged output resolves to a file that is not present in the output.
- **Why it matters:** Whatever put the bundle in this state, the shipped artifact has a dead link, which is why this is a blocking `error`. Unlike `LINK_MISSING_TARGET`, which flags source issues, this flags a post-build integrity failure.
- **The `fix` names the cause; the message deliberately does not.** Three different things produce this state and only the lane that emitted the issue knows which one it is holding, so the cause is carried in the per-issue remediation rather than asserted in the description. **Read the `Fix:` line on the issue, not this heading**, to learn which case you have:
  - **A link-rewriter bug** (the dominant case): VAT copied or rewrote inconsistently and a file the output was supposed to contain is missing. The generic fix below applies — report it.
  - **A deliberate policy drop:** the link's target is a file a glob `files:` entry matched and the never-package filter dropped in this same build (see [`FILES_GLOB_DROPPED_NEVER_PACKAGED`](#files_glob_dropped_never_packaged)). The issue keeps this code and stays a blocking `error` — the bundle really does have a dead link — but its `fix` says so and tells you to declare the file explicitly, point the link at content that ships, or drop the link. It does **not** ask you to report a VAT bug, because there is none. The cause is keyed on the drop VAT actually performed, never on the filename: in a build where no glob ran, a broken link to a `README.md` is an ordinary broken link and gets the generic remediation below.
  - **A file on the credentials list** (`.env.md`, say; see [`DATA_CREDENTIAL_FILE_NOT_ROUTED`](#data_credential_file_not_routed)): VAT bundles it as it is and neither follows nor rewrites its links, so a relative link in it can break. `vat skills validate` and the build warn of each one, once, and the `fix` says to rename the file, or to move it when its folder is what lists it (`.ssh/notes.md`). It never asks you to report a VAT bug: the cause is read from the packager's record of what it copied, so a copy bundled under another name gets this fix too. The `shipped-links` phase of `vat build` has no such record, so its `fix` names both causes. A `SKILL.md` that itself lies in such a folder is packaged the same way: what it links is not bundled.
- **Fix:** The issue's own `Fix:` line. For the generic case: report the issue, it indicates a VAT bug. As a temporary workaround, set `severity.PACKAGED_BROKEN_LINK` to `ignore` while the underlying bug is fixed.

### `FILENAME_COLLISION`

- **Default:** `error`
- **What:** Two source files package to the same destination path in the bundle; one would overwrite the other. Most often two same-basename files in different directories under the default `basename` resource naming.
- **Why it matters:** The build cannot produce a correct artifact: one file's content is simply lost, and every link to either source resolves to whichever file was written last. It is an `error` for that reason, not as a style opinion — overriding it to `ignore` does not make the bundle correct, it only stops VAT from saying so.
- **Fix:** Rename one of the files, or switch `resourceNaming` to a path-based strategy (`resource-id` or `preserve-path`) so the sources map to distinct destinations.

Reported like every other packaging finding — a located, coded issue on the build's issue channel, naming the owning skill and both colliding paths in project-relative coordinates. A collision in one skill fails that skill; the rest of the batch still builds.

### `PLUGIN_EXCLUDE_PATTERN_UNUSED`

- **Default:** `warning`
- **What:** An `exclude:` pattern on a marketplace plugin entry matched no file in that plugin's source tree during `vat claude plugin build`, so it excluded nothing from the built bundle. One finding per dead pattern, quoting it exactly as authored.
- **Why it matters:** `exclude:` is the escape hatch for junk the never-package defaults cannot know about (scratch dirs, design notes, internal fixtures). A pattern that matches nothing is a knob that silently no-oped: the author believes the junk is being held back, and it ships anyway. Zero matches is the only evidence available — nothing downstream can tell a mis-spelled pattern from a directory that was already clean.
- **Reported as a finding, not a log line.** A file leaving (or failing to leave) a bundle is part of the delta between what the config asked for and what shipped, so it reaches the build's `summary` like every other packaging finding. A build that quietly changed what ships while publishing `warnings: 0` is exactly what a CI consumer cannot see.
- **Why this is a `warning`, not an `error`:** the build produced a valid artifact and may need no edit at all — a pattern can go dead simply because the directory it targeted was deleted. It is louder than `info` because a pattern that no-ops is usually a typo, and the failure it hides (junk shipping to consumers) is invisible from the report.
- **Not a claim about shadowing.** Hit counting is per-pattern, so a pattern that matches files another pattern also matches is doing work and is never reported here.
- **Fix:** Check the pattern against the plugin source directory (patterns are relative to it, and a bare directory name covers its whole subtree), then correct the path — or drop the entry from the marketplace plugin entry's `exclude:` list if what it targeted no longer exists.

## Resource Registry Codes

*Fire when building the resource registry — `vat resources validate` and any command that crawls resources.*

### `DUPLICATE_RESOURCE_ID`

- **Default:** `error`
- **What:** Two files resolve to the same resource id after path normalization (e.g. `My Guide.md` and `my-guide.md` both produce `my-guide-md`).
- **Why it matters:** Resource ids must be unique — a collision means one file silently shadows the other in lookups, link resolution, and bundling. This surfaces as a reported issue rather than aborting the whole run with an uncaught error.
- **Which file wins:** the one whose resolved path comes first in UTF-16 code-unit order; the other is dropped and named in the finding. The order holds within one admission batch — a whole crawl, or a skill's bundled assets — and every registry lane admits its crawl as one batch, so every lane keeps the same file (`vat resources validate`, `vat audit`, `vat inventory`, `vat skills build`/`validate`) when the lanes list the same spelling of the same files, in any listing order, on a store hit or a fresh derive. A file the git index and the walk spell differently (a case-only rename made without `git mv`, NFD and NFC names on macOS) sorts by each lane's own spelling, so the lanes can keep different winners. A file already registered by an earlier batch keeps its id against a later one. `-` sorts before `/`, so `dup-hyphen/note.md` beats `dup/hyphen-note.md`.
- **Fix:** Rename one of the files so they produce distinct resource ids.

### `RESOURCE_UNREADABLE`

- **Default:** `error`
- **What:** A file the crawl enumerated could not be read, so it was skipped. Most often a committed symlink whose target is missing; also permissions, or a file deleted between enumeration and parse.
- **Why it matters:** Nothing in the file is checked — no links, no frontmatter, no bundle contents — while the crawl found it. It is counted in `examined` and its finding is located at it, in every verb that crawls (`vat resources validate`/`scan`, `vat rag index`, the skill lanes), at the severity `resources.validation` gives it, and a `--collection` run counts it when that collection holds it (its own patterns match it, or, for a data file a collection with `dataSchema` could claim, it claims it) — but nothing in it is checked, linked or indexed. Before this code existed, an unreadable file terminated `vat resources scan`/`validate` and `vat audit` with a raw `ENOENT` stack trace; the alternative of skipping it quietly would have traded a loud crash for a silent population change, which is worse. The finding names the file so the gap between "enumerated" and "validated" is accounted for rather than inferred.
- **Scope:** Only recognized filesystem errno codes (`ENOENT`, `EACCES`, `ELOOP`, `EISDIR`, …) are reported this way. A parse or indexing defect still throws, so a bug in VAT cannot disguise itself as a per-file warning.
- **Fix:** Repoint or delete the dangling symlink, restore the missing target, or fix the permissions. Set `severity.RESOURCE_UNREADABLE` to `warning` if a corpus is expected to contain unresolvable entries.

### `RESOURCE_PARSE_LIMIT_EXCEEDED`

- **Default:** `error`
- **What:** A file the crawl enumerated was not admitted because its parse was stopped at one of its limits: wall clock, heap, stack depth, output depth, rows or bytes, or input size. The finding names the file and the limit.
- **Why it matters:** Every parse runs in a bounded worker so that one pathological document cannot hang or crash the whole run. Like an unreadable file, nothing in it is checked. It is counted in `examined` and its finding is located at it, in every verb that crawls (`vat resources validate`/`scan`, `vat rag index`, the skill lanes), at the severity `resources.validation` gives it, and a `--collection` run counts it when that collection holds it (its own patterns match it, or, for a data file a collection with `dataSchema` could claim, it claims it) — but nothing in it is checked, linked or indexed. Nothing about the breach is stored, because time, heap and stack outcomes depend on the machine, so the next run parses the file again.
- **Fix:** Find what makes the file pathological to parse, such as nesting thousands of levels deep or a huge generated document, and simplify or exclude it. A breach on an ordinary file under heavy machine load clears on the next run.

### `RESOURCE_PARSE_WORKER_DIED`

- **Default:** `error`
- **What:** A file the crawl enumerated was not admitted because the parse worker holding it died without answering: it exited, or an uncaught error killed the thread. The finding names the file and the cause.
- **Why it matters:** Like an unreadable file, nothing in it is checked. It is counted in `examined` and its finding is located at it, in every verb that crawls (`vat resources validate`/`scan`, `vat rag index`, the skill lanes), at the severity `resources.validation` gives it, and a `--collection` run counts it when that collection holds it (its own patterns match it, or, for a data file a collection with `dataSchema` could claim, it claims it) — but nothing in it is checked, linked or indexed. Nothing about the death is stored, because a thread's death says nothing proven about the bytes, so the next run parses the file again. It is kept apart from a parse failure, which the bytes did cause and which is stored.
- **Fix:** Re-run. A death that repeats on the same file is a VAT defect, not the file's: report it with the named file and the cause in the message.

### `DOCUMENT_WITHHELD`

- **Default:** `warning`
- **What:** A Markdown or HTML document is on the credentials list ([`DATA_CREDENTIAL_FILE_NOT_ROUTED`](#data_credential_file_not_routed)), such as `.env.md` or a document in a `.ssh/` folder, so nothing in it was read: not its links, its frontmatter or its markup. It is counted in `examined`, and a link to it is still checked for existence. A listed file nothing here parses (a `.env`, a `.pem`) is not reported: no document check would have read it.
- **Why `warning`:** an author who relied on the check must learn that it said nothing about this file.
- **Emitted by,** located at the document:
  - every command that validates or scans a crawl of documents (`vat resources validate`, `vat resources scan`, `vat validate`, `vat verify`), so a `--collection` run reports those of that collection;
  - `vat resources check` with no `--check`, and with one when it reads a relation that has a column for what documents say (`blob_references`, `edges`, `resources`, `resource_tags`, `claude_rule_patterns`, `realization_conditions`), whichever columns it names, as each built-in check does, on an unchanged run too. `vat resources query` writes it to stderr for such a statement. `vat validate` runs both `validate` and `check`, so it reports a document in each phase;
  - for a document a skill links, `vat skills validate`, `vat skills build`, `vat build`, `vat skills package`, `vat skill review`, `vat skill test run` (on stderr) and `vat audit`, once a run however many skills link it. The bundle has the document itself, copied as it is. What it lacks is what that document links, unless the skill reaches that another way, so a relative link in the copy may be broken. A `SKILL.md` that lies in a listed folder is read, and reported because its links are not followed. A dry run rewrites nothing and reports nothing more than its validation.

  `vat rag index` says it as [`RAG_DOCUMENT_WITHHELD`](#codes-outside-the-overridable-framework).
- **Fix:** Rename the document, or move it out of the folder that lists it, if it holds no secret. Otherwise leave it out with `resources.exclude`, or waive it with `resources.validation.allow.DOCUMENT_WITHHELD`. One a skill links is waived in the skill's own `validation.allow`.

### `COLLECTION_MIME_CONFLICT`

- **Default:** `error`
- **What:** Two collections in `resources.collections` both match one file and declare different `mimeType` values for it. A file has one type and one parser, so the run used the built-in type table's answer for that file and ignored both declarations — the report completed, but the routing the config asked for did not happen.
- **Why it matters:** The conflict used to be recorded only as a `realization_conditions` row in the projection, which no command read: `vat resources validate`, `scan` and `check` all exited 0 and said nothing, on both lanes. A typed collection whose parse route silently fell back to the default is exactly the failure a `mimeType` declaration exists to prevent. The finding names the file and both collections because the fix is an edit to `vibe-agent-toolkit.config.yaml`, and an author who has to re-run the tool to learn which two collections disagreed has been told nothing.
- **Where it points:** the conflicted file, project-relative. One finding per file, however many extents realize it — the registry resolves the type for every admitted file itself.
- **Fix:** Make the two collections' `mimeType` declarations agree, or drop `mimeType` from the collection that should not be typing this file.

### `EXTENT_DIRECTORY_UNLISTABLE`

- **Default:** `warning`
- **What:** A **gitignored** directory could not be listed (`EACCES`, a descriptor shortage, a symlink cycle), so nothing beneath it was enumerated. The directory itself is recorded as a `gitignored` directory row and every readable sibling was enumerated. Nothing beneath a gitignored directory is in the validation population, so no count in this report is narrowed by it — what is unknown is only whether ignored rows are missing from the projection.
- **Why it matters:** A locked directory *inside* the population refuses the run by name under both extent sources (git and filesystem), which throw the same sentence at exit 2, and the remedy names the knob that is real for that root (an ignore rule inside a repository; none outside one); a locked directory inside ignored territory used to do the same, aborting every `vat resources` verb at exit 2 for a root-owned cache under an ignored `build/` and prescribing a `resources.exclude` that the projection never reads. The run now completes, and this finding is the record that the enumerator could not see everything it walked past.
- **Where it points:** the directory, project-relative.
- **Fix:** Fix the permissions on that directory if what is beneath it should be visible to the projection. Set `severity.EXTENT_DIRECTORY_UNLISTABLE` to `ignore` for a directory that is expected to be unreadable (a root-owned cache under an ignored build directory).

### `EXTENT_SYMLINK_NOT_REALIZED`

- **Default:** `info`
- **What:** A symbolic link in the tree is not realized: VAT never realizes a link's own path, so nothing in the projection is at that path and no size, Claude context chain or load, or `claude_rule_patterns` row counts it — although Claude Code reads a CLAUDE.md or rules file through a link. The finding names the target, root-relative, and says whether it is realized at its own path. A link whose target resolves outside the project root draws `EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT` instead, one that resolves to nothing draws `EXTENT_SYMLINK_TARGET_UNRESOLVED`, and one this host could not resolve draws `EXTENT_SYMLINK_TARGET_UNREADABLE`, so a query about declined links asks for all four codes.
- **Why it matters:** The projection declines every link on purpose — following one would enumerate one file under two names — but it used to decline them silently. A `link/CLAUDE.md -> ../other/CLAUDE.md` or a `.claude/rules/shared.md` linked in from elsewhere (a pattern the Claude Code docs recommend for sharing rules) was simply absent from every SQL question about sizes, chains and rule globs, and the clean answer read as complete. The row is a `realization_conditions` row, so a query can ask for it directly — for all four declined-link codes, or links are missing from the answer: `SELECT path, message FROM realization_conditions WHERE code IN ('EXTENT_SYMLINK_NOT_REALIZED', 'EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT', 'EXTENT_SYMLINK_TARGET_UNRESOLVED', 'EXTENT_SYMLINK_TARGET_UNREADABLE')`.
- **Where it points:** the link, project-relative. One finding per link, whichever enumerator ran; a gitignored link is reported only by a lane that keeps gitignored rows.
- **Fix:** Nothing to fix when the target is realized at its own path and nothing needs to count the link. If the link is a CLAUDE.md or rules file whose load matters to a budget or rules check, replace the link with the file (or an @ import of it) so VAT sees it at that path. Set severity.EXTENT_SYMLINK_NOT_REALIZED to ignore to silence it.

### `EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT`

- **Default:** `info`
- **What:** A symbolic link in the tree is not realized and its target resolves outside the project root, so the target is realized nowhere in this projection and is never named — its text can carry a home directory or any absolute path. Everything `EXTENT_SYMLINK_NOT_REALIZED` says about the link applies; this code adds only where the target lies, which decides whether Claude Code loads a linked rules file at all.
- **Why it matters:** Where a declined link points was already computed — it is the difference between *"to `docs/x.md`, which is realized at its own path"* and *"whose target lies outside the project root"* — and it survived only inside the row's `message`. The one consumer that needs it, [`CLAUDE_RULE_LINK_UNCHECKED`](#claude_rule_link_unchecked), is a predicate over rows and cannot resolve a link itself, so reading the verdict meant matching that sentence: a reworded clause would have changed a check's behaviour with nothing able to see it. `realization_conditions.code` is an open vocabulary, so the verdict is a second code rather than a nullable column on a row shape that reaches the store's DDL. The declined-link codes are one concern and are always read together — in VAT's own code through `DECLINED_SYMLINK_CODES`, and in SQL with `c.code IN ('EXTENT_SYMLINK_NOT_REALIZED', 'EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT', 'EXTENT_SYMLINK_TARGET_UNRESOLVED', 'EXTENT_SYMLINK_TARGET_UNREADABLE')`.
- **Where it points:** the link, project-relative — never the target. An out-of-root target's text is the author's machine, and no message or row column names it.
- **Decided by the host, as Claude Code decides it:** the link is resolved with every link on the way followed and compared with the root's own resolved path, so a target that leaves the root only through a symlinked *prefix* or a chain of links is outside, and a repository opened through a symlinked path is not misjudged. A link whose target text points outside but which resolves to nothing keeps this code; one whose lookup the OS refused or failed is `EXTENT_SYMLINK_TARGET_UNREADABLE` instead. An absolute target spelled for another platform (`C:/…`, `\\host\share\…`) is outside every root this host can see.
- **Blind spots:** the verdict is this host's. A link that resolves inside on one machine and outside on another is reported as each host sees it.
- **Fix:** Nothing to fix when nothing needs to count the link. If the link is a rules file or rules directory, Claude Code skips it too — it loads one reached through a link only when the target stays inside the directory the session started in — so copy or vendor the content into the repository rather than linking it in. What Claude Code does with a CLAUDE.md linked from outside the root is not sourced. Set severity.EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT to ignore to silence it.

### `EXTENT_SYMLINK_TARGET_UNRESOLVED`

- **Default:** `info`
- **What:** A symbolic link in the tree is not realized and resolves to nothing on this host — its target does not exist, the link loops, or it is a reparse point this host cannot follow: the OS looked and found nothing — while its target text stays inside the project root. Everything `EXTENT_SYMLINK_NOT_REALIZED` says about the link applies; this code adds that Claude Code reads nothing through it.
- **Why it matters:** Neither sibling code can say it truthfully. `EXTENT_SYMLINK_NOT_REALIZED` tells [`CLAUDE_RULE_LINK_UNCHECKED`](#claude_rule_link_unchecked) that the linked rule is in force, and `EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT` would call an in-root spelling outside. A dangling rules link is a rule the author believes is loaded and nothing is.
- **Where it points:** the link, project-relative.
- **Fix:** Point the link at a file that exists, or delete it. A link that dangles only on this host (its target is generated or checked out elsewhere) resolves where the target exists. Set severity.EXTENT_SYMLINK_TARGET_UNRESOLVED to ignore to silence it.

### `EXTENT_SYMLINK_TARGET_UNREADABLE`

- **Default:** `info`
- **What:** A symbolic link in the tree is not realized and this host could not resolve it: the OS refused or failed the lookup — a permission on the target or on a directory leading to it, an exhausted descriptor table, an I/O error, or a network share that is unreachable or refused its credentials (Windows answers `UNKNOWN` for both). Everything `EXTENT_SYMLINK_NOT_REALIZED` says about the link applies; this code adds that Claude Code reads nothing through it on this host, and the row's `targetFaultClass` column says why — refused, exhausted, busy, unsupported or device — with the errno in its message.
- **Why it matters:** It used to share `EXTENT_SYMLINK_TARGET_UNRESOLVED`, whose remedy — point the link at a file that exists, or delete it — is wrong for a link this host was not allowed to follow: the link does not dangle, and on a machine with the right permissions it leads wherever its text points. The same errno is a fault on every other lane — the link validator's existence walk (`LINK_TARGET_UNREADABLE`), `vat claude plugin build` and every install (`INPUT_UNREADABLE`) — so one link now gets one answer everywhere: *could not be read*, never *leads nowhere*. The fault class is a column (`realization_conditions.targetFaultClass`), so [`CLAUDE_RULE_LINK_UNCHECKED`](#claude_rule_link_unchecked) and any SQL check read the cause without matching `message`.
- **Where it points:** the link, project-relative. Its target is named only when its text stays inside the root.
- **Decided by the host:** Windows' `UNKNOWN` is here and not under `EXTENT_SYMLINK_TARGET_UNRESOLVED`: libuv (`src/win/error.c:172`) answers it both for a share that is not there and for credentials the share refused, so it cannot be read as "nothing there".
- **Fix:** Fix the permission on the target or on the directories leading to it, or reconnect the share — the link does not dangle, so deleting it is the wrong remedy. Set severity.EXTENT_SYMLINK_TARGET_UNREADABLE to ignore for a link that is expected to be unreadable on this host.

## Quality Codes

*Stance: see [Length and Shape](./skill-quality-and-compatibility.md#length-and-shape) and [Authoring](./skill-quality-and-compatibility.md#authoring).*

Best-practice checks about skill shape and content.

### `SKILL_LENGTH_EXCEEDS_RECOMMENDED`

- **Default:** `warning`
- **What:** `SKILL.md` line count exceeds the recommended limit; longer files degrade skill triggering.
- **Why it matters:** LLMs use the skill description and early content to decide whether to invoke a skill. Excessively long `SKILL.md` files dilute the trigger signal and slow down skill matching across large plugin sets.
- **Fix:** Split content into linked resources (progressive disclosure) or allow if the length is justified.

### `SKILL_TOTAL_SIZE_LARGE`

- **Default:** `warning`
- **What:** Total packaged line count exceeds the recommended limit.
- **Why it matters:** A large total bundle consumes context window when loaded. Skills that load too much content crowd out other skills and reduce the agent's effective working space during a session.
- **Fix:** Reduce bundled content, move references out of the bundle, or allow if the size is justified.

### `SKILL_TOO_MANY_FILES`

- **Default:** `warning`
- **What:** Packaged file count exceeds the recommended limit.
- **Why it matters:** Skills with many files are harder to maintain, harder for agents to navigate, and slower to load. High file counts often indicate a skill that should be split into multiple focused skills.
- **Fix:** Consolidate or restructure references, or allow if the file count is justified.

### `REFERENCE_TOO_DEEP`

- **Default:** `warning`
- **What:** Bundled link graph exceeds the recommended depth; deeply nested references hurt discoverability.
- **Why it matters:** Deeply nested reference graphs require many hops for agents to reach leaf content. Information buried several levels deep is rarely surfaced and harder to keep consistent.
- **Fix:** Flatten the reference structure or allow if depth is intentional.

### `DESCRIPTION_TOO_VAGUE`

- **Default:** `warning`
- **What:** `SKILL.md` description is too short to reliably trigger the skill.
- **Why it matters:** The description is the primary signal the LLM uses to decide whether to invoke a skill. A vague or minimal description causes the skill to be overlooked or triggered too broadly for unrelated requests.
- **Fix:** Expand the description with concrete triggers and use cases.

### `NO_PROGRESSIVE_DISCLOSURE`

- **Default:** `warning`
- **What:** Long `SKILL.md` with no linked references; progressive disclosure recommended.
- **Why it matters:** A long flat `SKILL.md` loads all content immediately into context regardless of what the agent needs. Progressive disclosure — linking to separate files — allows agents to load only what is relevant to the current task.
- **Fix:** Move background detail into linked resources and reference them from `SKILL.md`.

### `SKILL_DESCRIPTION_OVER_CLAUDE_CODE_LIMIT`

- **Default:** `warning`
- **What:** Frontmatter `description` exceeds 250 characters.
- **Why it matters:** Claude Code's `/skills` listing truncates descriptions at 250 characters (since v2.1.86). Descriptions longer than this lose their tail — and trigger keywords placed late in the description may never be visible to users scanning the listing.
- **Fix:** Shorten the description below 250 chars. Target ≤200 for a safety margin, or ≤130 if shipping a large skill collection (60+ skills) so the total budget fits. The softer companion to the 1024-char hard schema limit (`SKILL_DESCRIPTION_TOO_LONG`).

### `SKILL_DESCRIPTION_FILLER_OPENER`

- **Default:** `warning`
- **What:** Description opens with a meta-filler phrase that describes the skill-as-object rather than what it does (e.g., `This skill...`, `A skill that...`, `Used to...`, `Use when you want to...`, `Use when you need to...`).
- **Why it matters:** These openers waste the first — and highest-weighted — tokens of the description on boilerplate rather than trigger keywords. Anthropic's own examples never use them. Note: `Use when <concrete trigger>` is the recommended pattern and is explicitly allowed; only the vague `you want/need` variants are flagged.
- **Fix:** Lead with a verb phrase (`Extracts text from PDFs...`) or `Use when <concrete trigger>`.

### `SKILL_DESCRIPTION_WRONG_PERSON`

- **Default:** `warning`
- **What:** Description uses first-person (`I can...`, `I'll...`, `I'm able to...`) or conversational second-person (`You can...`, `You'll...`, `You should...`) patterns anywhere in the text.
- **Why it matters:** Anthropic's guidance is unambiguous: "Always write in third person. The description is injected into the system prompt, and inconsistent point-of-view can cause discovery problems." Their bad examples are literally `I can help you process Excel files` and `You can use this to process Excel files`.
- **Fix:** Rewrite in third person. `I can extract PDFs` → `Extracts text from PDFs`. `You can use this to...` → the action itself (`Processes...`, `Generates...`).

### `SKILL_CLAUDE_PLUGIN_NAME_MISMATCH`

- **Default:** `warning`
- **What:** For a [skill-claude-plugin](./architecture/skill-packaging.md) (a directory with both root `SKILL.md` and `.claude-plugin/plugin.json`), the plugin manifest's `name` does not match the skill's frontmatter `name`.
- **Why it matters:** In a skill-claude-plugin, the skill is the authoritative artifact and the plugin is a Claude-specific distribution wrapper. Name drift between the two confuses users (which name shows up in their installed-plugins list? which is referenced in config?) and usually indicates a packaging oversight. For canonical plugins (skills under `skills/<name>/`), this code does not apply — plugin names and individual skill names are independent by design.
- **Fix:** Align the names — update `plugin.json` `name` to match the skill's frontmatter `name` (the skill is authoritative). If the plugin is intentionally namespaced differently (e.g., `com.author.foo-plugin`), configure `validation.severity: { SKILL_CLAUDE_PLUGIN_NAME_MISMATCH: ignore }` or add a `validation.allow` entry with a reason.

### `SKILL_NAME_MISMATCHES_DIR`

- **Default:** `warning`
- **What:** The `name` field in frontmatter does not match the skill's parent directory name (kebab-case comparison). Skipped when `name` is omitted — schema inference handles that case.
- **Why it matters:** Agents resolve skills by name; a mismatch between the declared name and the directory the skill lives in usually indicates a copy/paste bug during authoring. Built outputs derive directory names from the frontmatter, so a mismatch at the source means the packaged artifact will appear under a different name than its source location suggests.
- **Fix:** Align them — rename the directory to match `name`, or update `name` to match the directory.

### `RESERVED_WORD_IN_NAME`

- **Default:** `warning`
- **What:** Frontmatter `name` contains a reserved word (`anthropic` or `claude`); Claude Code rejects non-certified skills using these words.
- **Why it matters:** Claude Code refuses to install skills containing `anthropic` or `claude` in the `name` unless they come from Anthropic's official certified set. Catching this at validate time shifts the failure left — from "Claude Code silently rejects my install" to a warning in `vat audit` / `vat skills validate` before the skill ships. Warning (not error) because some adopters may have legitimate downstream reasons to keep the name and accept the install restriction.
- **Fix:** Rename the skill to avoid `anthropic` or `claude` in the name (e.g. `claude-helper` → `conversation-helper`). Allow via `validation.severity: { RESERVED_WORD_IN_NAME: ignore }` if the skill is a certified Anthropic distribution.

### `SKILL_TIME_SENSITIVE_CONTENT`

- **Default:** `info`
- **What:** `SKILL.md` body contains a time-sensitive phrase (`as of November 2025`, `after July 2026`, `before March 2025`, `until December 2024`, or the year-first form `as of 2026-04`). One issue fires per matched line.
- **Why it matters:** Anthropic's best-practices doc advises against content that will become outdated — time-sensitive prose goes stale and misleads agents. The `info` severity reflects that this is sometimes intentional (historical context); it surfaces the pattern without asserting it is wrong.
- **Fix:** Remove the time qualifier, or move deprecated guidance into a clearly labeled `## Old patterns` section with a `<details>` block so agents skip it.

### `NON_PORTABLE_ASSET_REFERENCE`

- **Default:** `warning`
- **What:** A skill document references a bundled script/asset via a non-portable anchor — a path that won't resolve across the surfaces a skill runs on. This is a **family** of sub-checks rolled up under one code; each finding names the variant that fired (`[<label>]`) and carries a tailored fix. Current variants:
  - `claude-plugin-root` — `$CLAUDE_PLUGIN_ROOT` / `${CLAUDE_PLUGIN_ROOT}` / `$env:CLAUDE_PLUGIN_ROOT`
  - `claude-project-dir` — `$CLAUDE_PROJECT_DIR` / `${CLAUDE_PROJECT_DIR}` / `$env:CLAUDE_PROJECT_DIR`
  - `claude-skill-dir` — `$CLAUDE_SKILL_DIR` / `${CLAUDE_SKILL_DIR}` / `$env:CLAUDE_SKILL_DIR`
  - `api-skill-mount` — the Anthropic API code-execution container's literal mount point, `/skills/<name>/`, at a path boundary (start of line, or after whitespace, a quote, a backtick or an opening paren — so `~/.claude/skills/x/` and `.claude/skills/` in prose are not flagged)
  - `absolute-script-path` — an absolute path passed to a runtime (`node /Users/…/run.mjs`, etc.)

  Scans the `SKILL.md` body **and every markdown doc reachable through it** (the bundled link graph), since agents copy invocations from reference files too. One issue fires per matched line, located at the offending file (case-sensitive, so lowercase prose mentions are not flagged). Env-var matching covers three spellings — the bare `$NAME`, the braced `${NAME}`, and PowerShell's `$env:NAME` (a skill that documents a Windows invocation writes that one, and leaving it out flagged the bash line while waving through the PowerShell line beneath it). It is also brace-balanced: `${VAR:-$CLAUDE_PROJECT_DIR}` reports `$CLAUDE_PROJECT_DIR`, never the enclosing expansion's closing brace, and the operator forms (`${NAME:-…}`, `${NAME#…}`) still match.
- **Why it matters:** These anchors are host-specific or machine-specific — none is part of the portable Agent Skills contract, and each is absent on at least one surface a skill can be mounted on (a claude.ai upload, an API container, `~/.claude/skills/`). `CLAUDE_PLUGIN_ROOT` resolves to the *plugin* directory, not the skill, so authors append a `skills/<name>/…` segment that only exists under plugin mounting; under a standalone mount that path 404s on the agent's first invocation. `CLAUDE_SKILL_DIR` is set by Claude Code and expands to **empty** in the API code-execution container, so `node "${CLAUDE_SKILL_DIR}/scripts/x.mjs"` becomes `node "/scripts/x.mjs"`. `api-skill-mount` is the same mistake pointed the other way — the container's literal `/skills/<name>/` hardcoded into a skill, which resolves nowhere in Claude Code. Anthropic's [skill authoring best practices](https://platform.claude.com/docs/en/docs/agents-and-tools/agent-skills/best-practices) reference bundled scripts by skill-relative paths exclusively.
- **Fix:** For `claude-plugin-root`, `claude-skill-dir`, `api-skill-mount` and `absolute-script-path`, reference bundled files by a path relative to the skill directory (e.g. `scripts/run.mjs`) — never an env-var anchor, a host mount point, or an absolute path. A relative path resolves on every target because the **model** resolves it against the skill directory, not because cwd happens to be right; when a process genuinely needs an absolute path, instruct the agent to `cd` into the skill directory first rather than reaching for another variable. See the `vibe-agent-toolkit:vat-skill-authoring` skill → "Referencing bundled scripts and assets". `claude-project-dir` is different — see the note below.
- **The `claude-project-dir` variant has no mechanical fix.** `CLAUDE_PROJECT_DIR` is not an asset reference — it denotes the *user's repository*, the thing the skill operates **on**, not something it ships, and no skill-relative path can express it. Do not "fix" it by substituting a relative path; that changes the meaning and can re-anchor user artifacts onto the plugin install directory. If the skill genuinely operates on the user's project, take the location as an explicit parameter with `$CLAUDE_PROJECT_DIR` as a fallback, and ensure the skill's declared `targets` reflect the Claude Code dependency. The variant is retained because the coupling is real and worth surfacing — but it is a portability *fact*, not a defect.
- **Overriding:** because every variant emits this one code, a single `validation.allow` entry (or severity override) silences the **whole family** for a file — adding an esoteric variant never multiplies the override surface. Allow `paths` match the offending file's location, so an intentional mention (e.g. a doc teaching the anti-pattern) can be scoped to that doc.
- **Extending:** add a variant by appending a `{ label, pattern, fix }` row to `NON_PORTABLE_ASSET_VARIANTS` in `packaging-validator.ts` — no new top-level code. (An absolute Windows path in a link is reported by the link-integrity lane, not by this family.)

### `NON_PORTABLE_COMMAND`

- **Default:** `warning`
- **What:** A skill document instructs an agent to run a shell command that hard-codes a GNU/Linux-only utility or flag. This is a **family** of sub-checks rolled up under one code; each finding names the variant that fired (`[<label>]`) and carries a tailored fix. Current variants:
  - `timeout` — `timeout <arg>` (not installed on macOS by default)
  - `grep-pcre` — `grep -P` / `grep --perl-regexp` (PCRE unsupported by BSD/macOS grep)
  - `sed-i-no-backup` — `sed -i` with no attached suffix (GNU `sed -i` vs BSD `sed -i ''` differ; `sed -i.bak` is portable and not flagged)
  - `readlink-f` — `readlink -f` (on macOS, fails when the final path component does not exist, where GNU canonicalizes it; `-f` was absent from macOS entirely for years)
  - `date-d` — GNU `date -d` (BSD uses `-v` / `-j -f`)

  Patterns match commands in **command position** only — start of line, or after a pipe/semicolon/ampersand or a backtick/code fence — so bare prose nouns ("the request will timeout", "grep the logs") are not flagged. Scans the `SKILL.md` body **and every markdown doc reachable through it** (the bundled link graph), since agents copy invocations from reference files too. One issue fires per matched line, located at the offending file.
- **Why it matters:** Agents copy bundled commands verbatim. A command that only works on GNU/Linux fails the moment the skill runs on macOS/BSD — `timeout` is absent, `grep -P` errors, `sed -i` mangles its arguments, `readlink -f` fails on a not-yet-existing path, and `date -d` is rejected. The skill that "works on my machine" breaks on the user's first invocation elsewhere.
- **Maintaining the variants:** every variant asserts macOS/BSD behaviour that CI (Ubuntu + Windows only) cannot contradict, so the table is annotated `@vendor-claim` in `packaging-validator.ts` and comes due for re-verification on a clock. When a variant's macOS behaviour converges with GNU, **delete the variant** rather than rewording it — a detector that fires on portable code teaches adopters to ignore the code.
- **Fix:** Use a portable equivalent: `grep -E` for PCRE; `sed -i.bak`/an explicit suffix (or a temp file) instead of bare `sed -i`; a portable resolve instead of `readlink -f`; `date -v`/`-j -f` instead of `date -d`; gate `timeout` on availability (`command -v timeout`) or drop it. See the `vibe-agent-toolkit:vat-skill-review` skill.
- **Overriding:** because every variant emits this one code, a single `validation.allow` entry (or severity override) silences the **whole family** for a file — adding an esoteric variant never multiplies the override surface. Allow `paths` match the offending file's location, so an intentional mention (e.g. a doc teaching the anti-pattern) can be scoped to that doc.
- **Extending:** add a variant by appending a `{ label, pattern, fix }` row to `NON_PORTABLE_COMMAND_VARIANTS` in `packaging-validator.ts` — no new top-level code.

### `SKILL_FRONTMATTER_EXTRA_FIELDS`

- **Default:** `warning`
- **What:** Frontmatter contains a field outside the standard agentskills.io + Claude Code key set (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`, `argument-hint`, `disable-model-invocation`, `user-invocable`, `model`, `context`, `agent`, `hooks`). One issue fires per non-standard field.
- **Why it matters:** Non-standard frontmatter keys are silently ignored by spec-compliant consumers and create a portability trap — a project-specific `version:` or `team:` field looks declarative but carries no semantics off that project. The allowed set is derived from the Zod schema so it stays in sync as the spec evolves.
- **Fix:** Move custom data under `metadata.<key>`, or remove the field. Per-project configuration belongs in `vibe-agent-toolkit.config.yaml`, not SKILL.md frontmatter. Allow via `validation.severity: { SKILL_FRONTMATTER_EXTRA_FIELDS: ignore }` if the field is required by a non-VAT downstream consumer.

### `SKILL_CROSS_SKILL_AUTH_UNDECLARED`

- **Default:** `warning`
- **What:** `SKILL.md` body contains a `requires` / `depends on` phrase within ~60 characters of a backtick-wrapped sibling skill reference (`` `plugin:skill-name` ``) or an `ANTHROPIC_*_API_KEY` / `ANTHROPIC_*_KEY` environment variable, but the frontmatter `description` does not name that dependency (case-insensitive substring or humanized shard match).
- **Why it matters:** Agents select skills by description alone — if the description does not mention a prerequisite, the agent can load this skill without loading the sibling it depends on, or run it in an environment missing the required credential. The failure surfaces at runtime as a confusing error rather than a skill that refused to load.
- **Fix:** Name the dependency in the description (e.g. `Requires ado skill for auth`, `Uses the Anthropic Admin API. Requires ANTHROPIC_ADMIN_API_KEY.`). Allow via `validation.allow` with a `reason` when the dependency is genuinely runtime-optional.

### `SKILL_DESCRIPTION_STYLE_MIXED_IN_PACKAGE`

- **Default:** `warning`
- **What:** Sibling skills in the same package use a mix of YAML scalar styles for their `description` frontmatter line — folded (`description: >-`), literal (`description: |`), inline double-quoted (`description: "..."`), inline single-quoted (`description: '...'`), or inline plain. When two or more styles appear together, every skill in the package with a classifiable style receives the warning.
- **Why it matters:** Consistent YAML styling across a skill package is a low-cost signal that the skills were authored deliberately together. Mixed styles usually reflect copy-paste from heterogeneous sources and make packaging refactors (renames, reformats) noisier than they need to be. The rule is package-scoped because within-skill style is invisible to agents — it only matters when compared against siblings.
- **Fix:** Pick one YAML style and apply it to every skill in the package. Allow via `validation.severity: { SKILL_DESCRIPTION_STYLE_MIXED_IN_PACKAGE: ignore }` per package when mixing is deliberate.

### `PLUGIN_MISSING_DESCRIPTION`

- **Default:** `info`
- **What:** `.claude-plugin/plugin.json` lacks a `description` field.
- **Why it matters:** Plugin-dev's "Recommended Metadata" section names `description` as recommended. Claude Code surfaces the manifest description in the `/plugin` listing; without it, users see only the plugin name when browsing installed plugins.
- **Fix:** Add `"description": "..."` to plugin.json.

### `PLUGIN_MISSING_AUTHOR`

- **Default:** `info`
- **What:** `.claude-plugin/plugin.json` lacks an `author` field (or `author.name`).
- **Why it matters:** Plugin-dev names `author` as recommended metadata. Authorship is what makes "report upstream" actionable for corpus scanning, marketplace discovery, and downstream issue-routing.
- **Fix:** Add `"author": { "name": "..." }` to plugin.json.

### `PLUGIN_MISSING_LICENSE`

- **Default:** `info`
- **What:** `.claude-plugin/plugin.json` lacks a `license` field.
- **Why it matters:** Plugin-dev recommends `license`. License absence in shipped artifacts creates downstream redistribution ambiguity — adopters cannot tell at a glance whether a plugin is safe to vendor or extend.
- **Fix:** Add `"license": "MIT"` (or appropriate SPDX identifier) to plugin.json.

### `PLUGIN_TOPLEVEL_BIN_DIR`

- **Default:** `warning`. Deliberately **not** escalated by strict marketplace validation — see "Evidence" below.
- **What:** The plugin directory contains a non-empty top-level `bin/`.
- **Why it matters:** `bin/` and `scripts/` mean different things. Anthropic's [plugins reference](https://code.claude.com/docs/en/plugins-reference) documents `bin/` as *"Executables added to the Bash tool's `PATH`. Files here are invokable as bare commands in any Bash tool call while the plugin is enabled"*. `scripts/` is the conventional home for helper scripts a plugin ships — it is what the plugin-dev skill's recognized-directory list names, and helper scripts there are invoked by path rather than bare. A plugin whose executables are always invoked by an explicit path (`node "${CLAUDE_PLUGIN_ROOT}/bin/tool.mjs"`) is therefore using `bin/` without using what `bin/` provides.
- **Evidence — read this before raising the severity:** `bin/` is a **supported, documented** Claude Code feature (shipped in v2.1.91), and no published Anthropic source restricts it. Separately, a claude.ai-hosted marketplace sync has been **observed** to skip a plugin because it shipped a top-level `bin/`, surfacing only on the org admin console; the publish itself succeeded, so the plugin silently never appeared. VAT has **one** such observation and no documentation confirming the rule. That asymmetry is why this ships at `warning` and why the message reports an observation rather than asserting a restriction. If Anthropic documents the restriction, or the corpus produces more instances, revisit the severity per [validation-rule-design.md](validation-rule-design.md). The full evidence log — including what would change this verdict — is in [plugin-distribution-findings.md](contributing/plugin-distribution-findings.md).
- **Fix:** If nothing invokes these as bare commands, move them to `scripts/` and reference them by path. Keep `bin/` if you genuinely rely on PATH exposure and distribute through the Claude Code CLI — set `severity.PLUGIN_TOPLEVEL_BIN_DIR` to ignore, or scope a `validation.allow` entry to the plugin so the decision is recorded with a reason.
- **When it's fine:** A CLI-distributed plugin that wants bare-command invocation is using `bin/` exactly as designed.

### `PLUGIN_NAME_NOT_KEBAB_CASE`

- **Default:** `info`
- **What:** Plugin manifest `name` does not match `^[a-z0-9]+(-[a-z0-9]+)*$` (lowercase alphanumeric with single hyphens).
- **Why it matters:** Plugin-dev's "Name requirements" section: kebab-case is mandatory in Claude Code. The Zod schema already errors via `PLUGIN_INVALID_SCHEMA`; this dedicated code makes the finding actionable in audit output (the message names the convention rather than echoing a generic schema error).
- **Fix:** Rename to kebab-case. The schema-level error blocks the build regardless of this info code's severity; raising severity to `error` here is redundant.

### `SKILL_NAME_NOT_KEBAB_CASE`

- **Default:** `info`
- **What:** SKILL.md frontmatter `name` does not match `^[a-z0-9]+(-[a-z0-9]+)*$` (lowercase alphanumeric with single hyphens).
- **Why it matters:** Sister rule to `PLUGIN_NAME_NOT_KEBAB_CASE`; plugin-dev applies the same convention to skills. The Zod schema already errors via `SKILL_NAME_INVALID`; this dedicated code surfaces the same finding with a more actionable message.
- **Fix:** Rename to kebab-case.

### `SKILL_REFERENCES_BUT_NO_LINKS`

- **Default:** `info`
- **What:** A skill directory contains `scripts/`, `references/`, or `assets/` subdirectories, but the SKILL.md body has zero markdown links pointing into any of them.
- **Why it matters:** Plugin-dev's "Mistake 4: Missing Resource References" — bundled assets the body never links to are dead weight in the install. They ship but never load. This pattern often signals an author who intended progressive disclosure but didn't wire up the references.
- **Fix:** Add explicit markdown links from SKILL.md (or a linked file) into the bundled subdirectories, or remove the unreferenced directory. Assets consumed programmatically belong in `skills.config.<name>.files` as source/dest pairs — a declared dest is exempt, so do NOT restate them in `validation.allow`.

### `SKILL_BODY_NOT_IMPERATIVE`

- **Default:** `info`
- **What:** SKILL.md body contains second-person instructional openers — lines starting with `You ` followed by a modal verb (`should`, `can`, `need`, `must`, `will`, `may`) outside fenced code blocks and quoted blocks.
- **Why it matters:** Plugin-dev's "Mistake 3: Second Person Writing" calls this out as a top anti-pattern. Imperative form ("Configure the…") is more agent-readable than addressing a reader ("You should configure…"). Heuristic with bounded false-positive risk; ship at info to gather corpus signal before promoting.
- **Fix:** Rewrite as imperative ("Configure the MCP server…" instead of "You should configure…"). Allow via `validation.allow` if the line is documenting user dialog or a quoted prompt the heuristic mis-fires on.

## Plugin Inventory Codes

Structural checks derived from the plugin inventory layer. These codes fire when the inventory model detects a mismatch between what a manifest declares and what exists on disk. They are emitted during `vat audit` (and any future command that consumes the inventory layer). All four are detector-based (pure functions) — no filesystem I/O at detection time.

### `COMPONENT_DECLARED_BUT_MISSING`

- **Default:** `warning`
- **What:** A component path declared in the plugin manifest (`skills`, `commands`, `agents`, `hooks`, `mcpServers`, `outputStyles`, or `lspServers`) does not exist on disk.
- **Why it matters:** Claude Code logs a warn-level message and continues install when a declared component is absent — the plugin installs but the missing component is silently skipped. This is often a path typo, a file that was deleted without updating the manifest, or a build artifact that was not generated. Catching it at audit time shifts the failure from a silent runtime skip to a visible pre-flight warning.
- **Fix:** Add the missing file, remove the manifest declaration, or correct the path. Use `validation.allow` if the artifact is intentionally generated by an install-time build step.

### `COMPONENT_PRESENT_BUT_UNDECLARED`

- **Default:** `info`
- **What:** A component (skill, command, or agent) is present under the canonical layout but the manifest declares an explicit list that omits it; the runtime may silently skip it at install.
- **Why it matters:** Claude Code applies auto-discovery when the manifest _omits_ a field entirely. But when the manifest provides an explicit list (including an empty `[]`), auto-discovery is suppressed — only listed components are installed. A file that ships but is absent from the explicit list will be silently skipped. This code fires only when `declared !== null` (explicit list present); a missing field is intentional auto-discovery and is not flagged.
- **Fix:** Add the component to the appropriate manifest field, or remove the file if unintended. Skipped when the manifest omits the field entirely.

### `REFERENCE_TARGET_MISSING`

- **Default:** `error`
- **What:** A cross-component reference resolved from the manifest (e.g., a hook's `script` path, an MCP server's `path`) points to a file that does not exist on disk.
- **Why it matters:** These are direct manifest-level pointers — not auto-discovered paths but explicit path declarations. A missing target means the component cannot be loaded at all. Unlike a missing declared component (which the loader skips), a broken cross-reference causes the manifest to be malformed in a way that prevents the referencing component from initializing.
- **Fix:** Add the referenced file or correct the path in the manifest.

### `MARKETPLACE_PLUGIN_SOURCE_MISSING`

- **Default:** `error`
- **What:** A marketplace manifest declares a plugin with a `path`-based source that does not exist on disk, or that is not a directory inside the marketplace.
- **Why it matters:** Path sources in a marketplace are filesystem-relative installation targets. A missing source means the marketplace cannot install the plugin — the path is either a typo, a relative path that drifted after a directory move, or a build artifact that was never generated. Git/npm/unknown sources are out of scope (they resolve at install time from remote sources).
- **Fix:** Correct the source path or remove the entry from `marketplace.plugins[]`.

## Plugin Registry Codes

*Fire when validating the plugin registries Claude Code writes and owns — `installed_plugins.json` and `known_marketplaces.json` — during `vat audit`.*

These files are external data: VAT reads them, Claude Code writes them. Per VAT's Postel's Law rule (be liberal in what you accept from files you do not control) the schemas parse them **liberally** — unknown fields and unknown scope values pass through untouched instead of failing the run. Structural breakage (a missing `version`, a malformed plugin key, a non-array entry list) is still `REGISTRY_INVALID_SCHEMA` at `error`.

### `REGISTRY_SHAPE_DRIFT`

- **Default:** `info`
- **What:** An installed-plugins registry carries a field or a `scope` value that VAT's model does not recognize — the file Claude Code writes is newer than the model VAT reads it with. One observation per distinct unknown, not per entry.
- **Why it matters:** Liberal parsing alone would trade false errors for total blindness: Claude Code could add three new fields and a new install scope and VAT would report a clean run forever. This code is the visible half of the trade — VAT accepts the shape it does not understand *and says so*. It is the signal that VAT's registry model has fallen behind, and the input for updating it.
- **Fix:** No action needed — the unknown value was preserved, not rejected. Report the field so VAT's model can catch up, or set `severity.REGISTRY_SHAPE_DRIFT` to `ignore`.

## Compat Codes

*Stance: see [Compatibility](./skill-quality-and-compatibility.md#compatibility).*

Compat reasoning is layered. Parsers emit neutral **evidence records** (pattern matches with file/line/confidence). Evidence is rolled into **capability observations** — domain claims like "this skill requires local shell" — emitted as `CAPABILITY_*` codes at `info` severity. A verdict engine then compares observations against the plugin's declared targets and their runtime profiles, emitting `COMPAT_TARGET_*` codes only when there is an actual mismatch.

Capability observations are declarations, not judgments. When a plugin declares `targets: [claude-code]`, a `CAPABILITY_LOCAL_SHELL` observation matches — no verdict fires. Without a declared target, `COMPAT_TARGET_UNDECLARED` surfaces at `info` so adopters can make the decision explicit.

Scope in v1: detectors run against SKILL.md and its transitively linked markdown. Plugin-wide compat (hooks, `.mcp.json`) is covered by the `vat audit --compat` analyzer consuming the same observation/verdict pipeline.

### `CAPABILITY_LOCAL_SHELL`

- **Default:** `info`
- **What:** Skill references a local-shell tool (`Bash`/`Edit`/`Write`/`NotebookEdit`) or invokes a shell via fenced `bash`/`sh`/`shell`/`zsh` blocks.
- **Why it matters:** Local-shell access only exists on runtimes like Claude Code or Cowork. Surfacing the capability as an observation lets the verdict engine decide whether the declared target covers it.
- **Fix:** Informational. Declare a plugin target that provides shell (`claude-code`, `claude-cowork`) so this observation resolves to an expected verdict. Run `vat audit --verbose` to see the supporting evidence.

### `CAPABILITY_EXTERNAL_CLI`

- **Default:** `info`
- **What:** Skill invokes an external CLI binary not bundled with the skill (`az`, `aws`, `gcloud`, `kubectl`, `docker`, `terraform`, `gh`, `op`). One observation fires per distinct binary with `payload: { binary }`.
- **Why it matters:** External CLIs are environment-dependent. The runtime profile records which binaries are guaranteed; the verdict engine flags `COMPAT_TARGET_NEEDS_REVIEW` when a declared target has shell but no guarantee.
- **Fix:** Informational. Ensure the declared target guarantees the binary, or document the prerequisite.

### `CAPABILITY_BROWSER_AUTH`

- **Default:** `info`
- **What:** Skill appears to require an interactive browser login flow (MSAL imports, `az login`, `gcloud auth login`, `aws sso login`, `webbrowser.open()`).
- **Why it matters:** Browser-based auth requires a runtime with a browser capability. Non-browser auth (service principal, bearer tokens) is portable and intentionally not flagged.
- **Fix:** Informational. If a service-principal or bearer-token flow would work, prefer it. Otherwise declare a browser-capable target.

### `COMPAT_TARGET_INCOMPATIBLE`

- **Default:** `warning`
- **What:** The plugin's declared target runtime definitively lacks a required capability (e.g., `CAPABILITY_LOCAL_SHELL` observation on a `claude-chat`-only plugin).
- **Why it matters:** This is a genuine mismatch — the skill cannot run on the declared target. Emitted by the verdict engine using the runtime profile table as the source of truth.
- **Fix:** Narrow the declared target to runtimes that support the capability, or allow with a reason if the mismatch is intentional.

### `COMPAT_TARGET_NEEDS_REVIEW`

- **Default:** `warning`
- **What:** The declared target's capability profile covers the axis but a specific resource is uncertain (e.g., external CLI binary not in the target's preinstalled set).
- **Why it matters:** Between "definitely works" and "definitely broken" — the adopter should document the prerequisite or allow the issue with a reason.
- **Fix:** Document the prerequisite in the skill description or allow with a reason.

### `COMPAT_TARGET_UNDECLARED`

- **Default:** `info`
- **What:** The skill has capability observations but no target is declared at any layer (`plugin.json`, `marketplace.json` defaults, `vibe-agent-toolkit.config.yaml`).
- **Why it matters:** Absence of a target declaration is not the same as "compatible everywhere." Surfacing the gap lets adopters make the choice explicit.
- **Fix:** Declare targets in `vibe-agent-toolkit.config.yaml` (`skills.config.<name>.targets`), `plugin.json`, or marketplace defaults.

## Claude Rule Codes

*Fire from the resource projection, about the `.claude/rules/` files a repository ships.*

A rules file with a `paths:` list is **path-scoped**: Claude Code does not load it at session start, it loads when the agent touches a file one of those globs matches. That is what makes the globs load-bearing. An unscoped rule is loaded at launch and is charged to the `claude_context_loads` rows `vat claude context` reports instead; a path-scoped rule costs nothing until it fires, and a path-scoped rule whose globs match nothing costs nothing ever, because it cannot fire.

### `CLAUDE_RULE_GLOB_INERT`

- **Default:** `info`
- **What:** A path-scoped rules file under `.claude/rules/` declares a `paths:` glob that matches no file VAT can see — tracked files, and untracked files git does not ignore — so no such file can load that rule. Reported per inert pattern, not per rule: a rule whose other patterns still match is reported only for the dead one. A `!` pattern is reported when it excludes no file the rule would otherwise load, so it has no effect. A glob that matches nothing VAT can see but covers gitignored territory is **not** reported: its row has status `gitignored`, because Claude Code reads the filesystem and may still load the rule.
- **Why it matters:** The failure is silent in the direction that matters. A rule that loads and is ignored is at least visible in the transcript; a rule whose glob matches nothing is never offered to anybody, so the author sees no output and reads the absence of findings as compliance. Nothing else in the repository reports it either — the file is present, well-formed, committed and reviewed, and every signal short of a match says the rule is in force. The usual cause is ordinary drift rather than a bad glob: a directory is renamed or moved and the pattern that named it stays behind, which is exactly the edit nobody thinks to grep `.claude/` for.
- **Why `info` and not `warning`:** New rules ship at `info` or `warning` per [validation rule design](./validation-rule-design.md), and this one has no observed population at all to argue itself up the ladder. The only corpus measured so far is one adopter carrying **245 rules across 673 `paths:` globs, of which zero were inert** — measured with the picomatch matcher VAT used before it adopted Claude Code's own gitignore engine, and not re-measured since. It says the pattern had not yet been caught firing, nothing more. There is also a legitimate arm the detector cannot tell from a typo by looking: a glob deliberately written ahead of the tree it will govern is inert and correct. `info` keeps the observation visible while a corpus accumulates; the [graduation path](./validation-rule-design.md#graduation-path) is how it earns a louder default, once evidence shows inert globs are dominantly dead rather than deliberate.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase (the same run), as the built-in check `claude-rule-glob-inert` — one of VAT's default-on rules, which run whether or not the project declares any `resources.checks` of its own. It is a TypeScript predicate over the projection's `claude_rule_patterns` rows and never SQL, so a default-on rule never makes a query engine part of anybody's gate; `--check claude-rule-glob-inert` runs it alone, and the entry it contributes to `data.checks` carries `builtin: true`.
- **Ask it yourself:** the facts are ordinary projection rows, so the built-in is the default *report* rather than the only way to ask. Copy this into `resources.checks` under a name of its own (a declared check named like a built-in is refused at config load) and narrow it — the built-in stays available and a severity override silences it:
  ```sql
  SELECT p.pattern, p.ordinal,
         (SELECT r.path FROM resource_realizations r
           WHERE r.resourceId = p.resourceId LIMIT 1) AS path
    FROM claude_rule_patterns p
   WHERE p.status = 'inert'
  ```
  ⚠️ `status = 'inert'`, never `status != 'matched'`. Two other statuses also have a null witness, and neither means the glob is dead. `unevaluated` means VAT never ran the matcher for that ONE pattern, because it is the entry that exhausted the vendor's expansion budget — which is spent per pattern as the list is walked, so a live glob beside a refused one is evaluated and reported normally. `gitignored` means the glob matched nothing VAT can see and covers gitignored territory, which VAT never reads and Claude Code does. Counting either one reports a VAT blind spot as the author's typo, and deleting the glob could break a rule that still loads.

  The per-FILE question — *which rules files fire on nothing at all* — is a different aggregate, and the intuitive form of it is wrong. Rules files absent from `claude_context_loads` looks like the answer and is `status != 'matched'` wearing a `LEFT JOIN`: that relation holds one row per glob that CAN fire, so a pattern the expansion budget refused has no row there either, and a rule whose globs were all refused reads as dead while firing perfectly well. Aggregate the pattern table instead. A file is dead only when EVERY one of its globs is `inert`, so a single `unevaluated` or `gitignored` glob keeps it alive. Take the size from `blobs`, because `resource_realizations` has no size column:
  ```sql
  SELECT r.path, b.bytes, COUNT(DISTINCT p.ordinal) AS globs
    FROM claude_rule_patterns p
    JOIN resource_realizations r ON r.resourceId = p.resourceId
    JOIN blobs b ON b.contentKey = r.contentKey
   GROUP BY r.path, b.bytes
  HAVING SUM(p.status != 'inert') = 0
  ```
- **Blind spots:** VAT never sees a gitignored file, but Claude Code reads the filesystem. So a glob over ignored territory (`dist/**`, `build/**/*.js`) gets status `gitignored` and is not reported. VAT decides this two ways, both on the glob as Claude Code reads it (so `dist`, `dist/` and `dist/**` get one answer). It asks git about a path the glob matches and a file beneath it (`dist/**/*.js` asks about a `.js` file), which works whether or not `dist/` has been built yet. And it checks every ignored file and directory git lists, which is what catches a glob that matches at any depth (`dist/**` next to an ignored `packages/a/dist/`). Two shapes still get reported even though the rule may load: a glob whose only matches would sit inside an ignored directory it does not itself name (`docs` when the ignored `sub/` holds a `docs/`), because seeing that would mean reading ignored territory; and a glob whose files an ignore line names but that do not exist yet, unless the name VAT tries happens to be one the ignore line matches. Outside a git repository nothing is ignored, so no glob gets `gitignored`. A rules file under a *nested* `.claude/rules/` is matched against both the repository root and its own project directory, because the vendor does not say which base applies; it is reported only when dead under both.
- **Fix:** First check whether the glob covers ignored or generated output that VAT cannot see (a glob whose only matches would sit inside an ignored directory it does not itself name, or files an ignore line names that have not been generated yet). If it does, keep it. Otherwise delete the dead glob, or correct it to the path it meant — VAT reports the pattern and never rewrites it. The usual causes are a directory renamed or moved out from under the pattern, a missing `**` between segments, or a leading `./` (Claude Code never matches `./docs/**`; write `docs/**`). If the glob is deliberately ahead of its files, or scopes ignored output, set `resources.validation.severity.CLAUDE_RULE_GLOB_INERT` to `ignore`.

### `CLAUDE_RULE_FRONTMATTER_INVALID`

- **Default:** `warning`
- **What:** A rules file under .claude/rules/ has YAML frontmatter VAT could not read — it does not parse, or it parses to a sequence, a scalar or a typed value (!!set, !!omap, !!timestamp, !!binary) rather than a mapping — so VAT read no paths: from it: the rule is counted as if it had no paths: (a project-root rule at launch, a nested one on demand), and `claude_rule_patterns` holds no row for any glob it declares — which is why `CLAUDE_RULE_GLOB_INERT` cannot report them. What Claude Code does with such a file is not documented.
- **Why it matters:** `CLAUDE_RULE_GLOB_INERT` reads pattern rows, and an unparseable `paths:` list produces none — so a broken rule passed that check silently, the "check that cannot fail" shape. The common cause is invisible in review: `- **/x/*.ts` looks like a glob and is a YAML **alias** (a leading `*`), so the parse fails and the whole list is gone. VAT's own reading (no `paths:`, so a project-root rule loads at launch and a nested one on demand) is a guess about the harness, and the finding says so; the vendor documents no behaviour for unparseable rules frontmatter.
- **Why `warning` and not `info`:** unlike an inert glob, which may be written deliberately ahead of its files, YAML that does not parse has no deliberate arm — it is never what the author meant. It does not ship at `error` because no corpus has yet measured how often it fires ([validation rule design](./validation-rule-design.md)).
- **Why it differs from `FRONTMATTER_INVALID_YAML` (`error`):** the same file, when `vat resources validate` crawls it, also draws [`FRONTMATTER_INVALID_YAML`](#frontmatter_invalid_yaml) — one fact, two lanes. That code is `vat resources validate`'s general parse check over every markdown file it crawls, and a project that runs validate already fails on it. This code is the default-on `vat resources check` report for a tree that may never run validate, and it names the consequence validate cannot: the rule's globs are missing from `claude_rule_patterns`. It follows the new-rule floor; raise it with `resources.validation.severity.CLAUDE_RULE_FRONTMATTER_INVALID: error` to fail `vat resources check` on it — and with it `vat validate`, whose `checks` phase runs the same built-ins.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase, as the built-in check `claude-rule-frontmatter-invalid`, beside `claude-rule-glob-inert`. One finding per rules file, at the file, with `field: frontmatter` and the parser's first line of explanation.
- **Ask it yourself:**
  ```sql
  SELECT DISTINCT r.path, COALESCE(b.frontmatterError, CASE WHEN b.frontmatterNotAMapping THEN 'the frontmatter block is valid YAML but not a YAML mapping — it decodes to a sequence, a scalar or a typed value (!!set, !!omap, !!timestamp, !!binary), so it declares no keys at all' END) AS frontmatterError
    FROM resource_realizations r
    JOIN blobs b ON b.contentKey = r.contentKey
   WHERE (b.frontmatterError IS NOT NULL OR b.frontmatterNotAMapping)
     AND r.resourceId IN (SELECT t.resourceId FROM resource_tags t WHERE t.tag = 'rules-file')
  ```
- **Fix:** Fix the YAML. The usual cause is a glob that starts with * left unquoted — YAML reads a leading * as an alias — so quote every paths: entry ("**/x/*.ts"); a value containing ": " needs quoting for the same reason. A block that is valid YAML but decodes to a sequence, a scalar or a typed value draws the same code: frontmatter has to be a mapping for paths: to exist at all. Set resources.validation.severity.CLAUDE_RULE_FRONTMATTER_INVALID to ignore to silence it.

### `CLAUDE_RULE_LINK_UNCHECKED`

- **Default:** `warning`
- **What:** A `.claude` directory, a `.claude/rules/` directory, or a file under one is itself a symbolic link. VAT realizes no link path, so the linked rule is in no `claude_rule_patterns` row and in no `blobs` row at that path — `CLAUDE_RULE_GLOB_INERT` cannot see its `paths:` globs and `CLAUDE_RULE_FRONTMATTER_INVALID` cannot see its frontmatter. Whether the rule is in force depends on where the link points, and the finding says which of four arms applies: Claude Code loads a rules file or directory reached through a link whose target stays inside the directory the session started in, skips one whose target resolves outside it, loads nothing through a link that resolves to nothing, and loads nothing on this host through a link this host could not resolve.
- **Why it matters:** Both other rule checks PASS on a linked rule, and a pass is the answer an adopter reads as "checked". The only prior trace was an `EXTENT_SYMLINK_NOT_REALIZED` row at `info`, whose message is about link targets and never mentions rules; finding it required knowing to write the SQL. The shape is ordinary — a link is how a repository points at one rule set from several places — so the number of rules any check has actually looked at falls silently as a project uses more of them.
- **Where the link points decides whether the rule loads at all, and the message splits on it:** read from the shipped Claude Code 2.1.280 binary ([`docs/external/claude-code-rules-paths-behaviour.md`](./external/claude-code-rules-paths-behaviour.md), "Symlinked rules"), a rules file or rules directory reached through a link whose target resolves **outside the directory the session started in** is skipped — the directory arm returns `[]`, the file arm `continue`s — while a target that stays inside is loaded normally, and a link that resolves to nothing loads nothing. So the four arms are different defects and carry different remedies. In-root: the rule governs the session and nothing checked it, so stop linking and VAT can check it. Out-of-root: the rule never loads, and an author who linked a rule set in from a sibling repository has a rule set that is not in force anywhere — **sharing one rule set across repositories by symlink does not work** in the lanes VAT models, and VAT's blind spot is the lesser problem beside that. Unresolved (dangling, a loop): the rule the author believes is loaded does not exist, so point the link at a file that exists or delete it. Unreadable (the OS refused or failed the lookup on this host): the link does not dangle, so fix the permission or the share, never delete the link — and the message promises no more than that, because the row cannot say where the link leads: one whose target lies outside the project root is skipped once it resolves too. The check is a predicate over rows and resolves no link itself; it reads the arm from the condition row's own code — [`EXTENT_SYMLINK_NOT_REALIZED`](#extent_symlink_not_realized), [`EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT`](#extent_symlink_target_outside_root), [`EXTENT_SYMLINK_TARGET_UNRESOLVED`](#extent_symlink_target_unresolved) or [`EXTENT_SYMLINK_TARGET_UNREADABLE`](#extent_symlink_target_unreadable) — never from the row's prose, which is why that verdict is a code and not a sentence. One code and one severity still cover all four arms: an adopter governs the concern with one `resources.validation.severity` entry. The in-root arm hedges on one point the out-of-root arm does not need to: the two directories are not the same question — the harness asks about its original working directory and VAT about the project root — so a session started in a subdirectory can refuse a link VAT calls in-root.
- **Why `warning` and not `info`, on every arm:** a new rule ships at `info` or `warning` per [validation rule design](./validation-rule-design.md). Unlike an inert glob, which can be written deliberately ahead of its files, this has no arm where the report is wrong: VAT genuinely did not check the file, and it says so rather than guessing. It is `warning` rather than `error` because the link itself is legitimate and the remedy — stop linking, or accept the blind spot — is a project's call. The out-of-root arm is **not** demoted for being VAT's blind spot twice over: a rule set that silently fails to load is at least as much worth an author's attention as one that loads unchecked, and one severity keeps one `resources.validation.severity` entry governing the whole concern.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase, as the built-in check `claude-rule-link-unchecked`, beside `claude-rule-glob-inert` and `claude-rule-frontmatter-invalid`. One finding per link PATH — a link met by both enumerators is two `realization_conditions` rows carrying one path.
- **Ask it yourself:**
  ```sql
  SELECT DISTINCT c.path
    FROM realization_conditions c
   WHERE c.code IN ('EXTENT_SYMLINK_NOT_REALIZED', 'EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT', 'EXTENT_SYMLINK_TARGET_UNRESOLVED', 'EXTENT_SYMLINK_TARGET_UNREADABLE')
     AND (c.path = '.claude' OR c.path GLOB '*/.claude'
          OR c.path = '.claude/rules' OR c.path GLOB '*/.claude/rules'
          OR c.path GLOB '.claude/rules/*' OR c.path GLOB '*/.claude/rules/*')
  ```
  ⚠️ `GLOB`, never `LIKE`. SQLite's `LIKE` is ASCII-case-insensitive by default and `GLOB` is not, and the built-in compares path segments byte for byte. Written with `LIKE` this statement selected `.CLAUDE/rules/a.md`, `.Claude/Rules/a.md`, `.claude/RULES/a.md` and `X/.CLAUDE` — none of which the built-in reports — and disagreed with itself besides, because the two `=` arms were case-sensitive and the four `LIKE` arms were not.
- **A link at `.claude` itself is reported too.** `sub/.claude -> ../.claude` carries a whole rules directory with it, and the link's own path never contains the `rules` segment — so a predicate that looked for `.claude` followed by `rules` read the commonest shape of this defect as "not a rules link" and said nothing.
- **Blind spots:** it reports what the enumerators declined, so it sees a link only where the crawl's `include`/`exclude` would admit the link's path. VAT never follows the link either way: the `paths:` globs and frontmatter of the linked file stay unread, and this code says so rather than guessing at them. **A link at a higher ancestor is not reported at all** — `sub -> ../shared`, where the target holds `sub/.claude/rules/*.md`, hides a whole rules tree and draws nothing here. That is a narrowing, not an oversight: the condition row is at `sub`, VAT follows no link, and no column says what the target holds, so the only predicate that would catch it is "every declined link is a possible hidden rule set" — which reports `CLAUDE.md -> AGENTS.md` and every vendored tree in the corpus. The code claims the narrow thing, and closing the wider class needs a column describing what a declined link's target contains.
- **Fix:** For a target inside the project root the rule is in force and unchecked: replace the link with the file itself, or with an `@` import of the shared file from a rules file that is not a link, if you want VAT to check its globs and frontmatter. For a target outside it the rule is in force nowhere, because Claude Code skips the link too — copy or vendor those rules into the repository, since sharing one rule set across repositories by symlink does not work. For a link that resolves to nothing no rule is loaded through it: point it at a file that exists or delete it. For a link this host could not resolve, fix the permission or the share rather than deleting it. Keep the link and set `resources.validation.severity.CLAUDE_RULE_LINK_UNCHECKED` to `ignore` to accept the blind spot.

## Data Routing Codes

*Fire from the resource projection, about the project's own `resources.extractors` routing.*

### `DATA_INCLUDE_GLOB_INERT`

- **Default:** `warning`
- **What:** A `resources.extractors.data.include` glob matches no `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file in the run (outside `**/node_modules/**`), so it routes nothing: a `data__*` statement about a file it was meant to route answers zero rows. Reported once per glob, even when the defaults route other files.
- **Why a finding and not a refusal:** it used to refuse every `data__*` statement as `CONFIG_INVALID`. An adopter's fixture tree, built to exercise one check, lacked a file another check's glob routes, and the refusal made the whole tree unqueryable, so its harness had to strip globs from the committed routing. The other routed files still answer, so the glob is named and the run goes on. A declared block that routes no file at all still refuses (`CONFIG_INVALID`, under [Data instance codes](#data-instance-codes)): then every `data__*` relation would answer from nothing.
- **Why `warning`:** the glob is the project's own declaration, so a match of nothing is dominantly a typo, a file that moved, or a glob for an extension `include` never routes. A glob written ahead of its file is the legitimate arm, and `allowEmpty` declares it.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase, beside the files the population did not admit, before any check runs. `vat resources query` reports no finding of its own: it writes the same finding, with its code and at the severity `resources.validation.severity` resolves (so `ignore` silences it), to stderr when its statement names a `data__*`, `workspace_*` or `tsconfig_*` relation.
- **Fix:** Fix the glob: an `include` routes by extension, so a file with another extension belongs under `jsonc` in `resources.extractors.data` instead. If the glob is expected to match nothing, set `allowEmpty: true` on `resources.extractors.data` (which also excuses a block that routes nothing), or set `resources.validation.severity.DATA_INCLUDE_GLOB_INERT` to `ignore`.

### `DATA_CREDENTIAL_FILE_NOT_ROUTED`

- **Default:** `warning`
- **What:** A `resources.extractors.data` glob (an `include`, a `jsonc` glob or a default), or a collection's `validation.dataSchema` claim, matches a file of a named credentials kind, and the data instance never stores one, whatever glob matches it. The named kinds are a closed list matched by the file's name and the folders it lies in, those above the project included, case-insensitively, at any depth: `.yarnrc`, `.netrc`, `_netrc`, `.git-credentials`, `.pypirc`, `.env`, `.env.*`, `*.env`, `.envrc`, `.docker/config.json`, `.dockercfg`, `.config/gh/hosts.yml`, `.config/gh/hosts.yaml`, `.aws/credentials`, `.kube/config`, `kubeconfig`, `kubeconfig.yaml`, `kubeconfig.yml`, `*.kubeconfig`, `.pgpass`, `.cargo/credentials`, `.cargo/credentials.toml`, `.gem/credentials`, `.terraformrc`, `terraform.rc`, `*.tfvars`, `*.tfvars.json`, `*.tfstate`, `*.tfstate.backup`, `.ssh/**`, `auth.json`, `local.settings.json`, `credentials.json`, `client_secret*.json`, `*service-account*.json`, `application_default_credentials.json`, `.htpasswd`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.der`, `*.gpg`, `*.jks`, `*.keystore`, `*.ppk`, `*.crt`, `*.cer`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, `id_ed25519_sk`. A `data__*` statement about the file answers zero rows. Reported once per path; only the path is named, and the content is never parsed or stored (it is hashed, as every file the run reads is, to key it). The list is not a guarantee: a secret in a file under any other name, or a hard link to a listed file (a name check cannot see one), is routed like any ordinary file, so keep secrets out of files a glob routes. The folders are those of the project's real path and of the path given to the command as its argument: the name of a link in the middle of a chain is not seen, nor, except on Windows, of one reached by `cd` or `--cwd`, so give the path as the argument where the command takes one, or list the file under `exclude` (for maps, `resources.unmapped`). An `.npmrc` is not refused: it is always read as variant `ini`, which keeps only its allowlisted keys. A `.yarnrc.yml` or `.yarnrc.yaml` is not refused: it routes as variant `yarnrc`, which keeps, of a document whose root is a map, only these top-level keys (any other root is a `DATA_PARSE_ERROR` with a fixed message, and no tag is kept): `checksumBehavior`, `compressionLevel`, `defaultSemverRangePrefix`, `enableGlobalCache`, `enableImmutableInstalls`, `enableScripts`, `enableStrictSsl`, `enableTelemetry`, `nmHoistingLimits`, `nmMode`, `nodeLinker`, `npmPublishAccess`, `npmPublishRegistry`, `npmRegistries`, `npmRegistryServer`, `npmScopes`, `packageExtensions`, `plugins`, `pnpMode`, `supportedArchitectures`, `yarnPath`. Any other key, among them `enableHardenedMode`, `npmMinimalAgeGate`, `catalog` and `cacheFolder`, answers zero rows. Under a kept key every key starting `npmAuth` is dropped at any depth, and so is any scalar or map key that holds a URL with a password, a query string, or a username (an ssh or git+ssh URL naming only its user is kept), any value or key no URL parser accepts that holds an `@` or a `?` (unless it is wholly an npm package descriptor such as `left-pad@*` or `react@>=16 <18`, or is path-shaped such as `.yarn/plugins/@yarnpkg/plugin-x.cjs`, which is kept; an `npm:` alias descriptor such as `left-pad@npm:1` is dropped), any flow-collection key, and any key that is an alias.
- **Why the rule is built in:** data rows live in the projection store under the cache root, which the documented CI setup saves to the CI cache, and any statement can read them. Routing reads every file the population holds, which includes untracked files no ignore rule covers, so a token a tool wrote into the working tree and never committed would be stored the moment a broad glob such as `**/*.yml` matched its file. A rule a project had to opt into would protect nobody who did not know to.
- **Why `warning`:** the rule has already decided and the run goes on, but a check reading that file passes on zero rows, and its author must learn why.
- **Emitted by:** `vat resources check` and `vat validate`'s `checks` phase, beside `DATA_INCLUDE_GLOB_INERT`; `vat resources query` writes it to stderr when its statement names a `data__*`, `workspace_*` or `tsconfig_*` relation. When the credentials rule is why a declared block routed no file at all, the `CONFIG_INVALID` refusal names it.
- **Waiving one file:** the finding's location is the path, so `resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED: [{ paths: ['.env.example'], reason: '...' }]` waives exactly that file (`.env.*` matches `.env.example`). Prefer that, or `exclude` for a path, to the project-wide severity override, which silences every credentials file.
- **Fix:** Read the setting from a file that holds no secret. To silence the warning for one path, route it away with `resources.extractors.data.exclude`, or waive it with `resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED`.
- **Everywhere else, nothing of its text is stored:** whatever a glob or a collection says, a listed file (`.npmrc`, `.yarnrc.yml` and `.yarnrc.yaml` included) keeps its path, size, token estimate and content identity, and VAT looks for nothing inside it: no reference, heading, anchor, frontmatter, memory import or TypeScript fact. Its `contentKey` starts `withheld.`, and `blob_conditions` has one row for it, code `BLOB_TEXT_WITHHELD`, severity `info`. That row is to query, is never a finding itself, and fails no run (what names the files in a report is a warning of the command that would have read them: [`DOCUMENT_WITHHELD`](#document_withheld), [`TS_CREDENTIAL_FILE_NOT_ROUTED`](#ts_credential_file_not_routed) and this code): `SELECT r.path FROM resource_realizations r JOIN blob_conditions c ON c.blob = r.contentKey WHERE c.code = 'BLOB_TEXT_WITHHELD'`. A link to such a file is still checked for existence, an anchor into one is not judged, and an import of a listed script (`.env.js`) still resolves, with the script's own imports not followed. What `data` keeps of an `.npmrc` or a `.yarnrc.yml` is unchanged. The same holds of the parse cache, whichever command runs. A file read because of what it is, not of its name (a `SKILL.md`, an agent or a command in a `.ssh/` folder, a document of an OKF bundle), is parsed and judged for the run and kept nowhere; an OKF finding about a listed document names the rule and quotes nothing. A listed file that does not parse is said not to, and what the parser said is not repeated, since it can quote the file. One named as a schema (`dataSchema`, `frontmatterSchema`, `--frontmatter-schema`, a `$ref`) is refused by its path and not read, and so is one given to `vat audit settings --file` or `vat corpus scan` (`USAGE_INVALID`), whether it parses or not. `vat rag index` leaves a listed document out of its index ([`RAG_DOCUMENT_WITHHELD`](#codes-outside-the-overridable-framework)).
- **Known limit, a listed file a command works on:** where a listed file is itself the config, settings, manifest or `SKILL.md` a command works on (reached through a link, or because the project lies in a folder like `.ssh`), what VAT says about it can include names and values from it. Nothing of it is stored, and what a parser says of it is not repeated.
- **Copies:** a copy of a listed file under a name that is not listed is judged by its own name by whatever reads it after the packager. A bundle flattens folders, so `.ssh/notes.md` is `resources/notes.md` in it, and a command that crawls the bundle, or a plugin installed from it, reads and stores that copy as any document. `vat verify` and `vat claude marketplace validate` read the bundle whether or not git ignores it, and `vat build` crawls its own output when git does not ignore `dist/`. Keep such a file out of a skill.
- **Known limit, URLs:** a URL's login or query in a file that is not on the list is stored as written, in the store and in the parse cache, because a link check needs the real URL to ask it (`https://user:token@host/`, `?sig=...`). Keep such URLs out of files VAT reads; after one is removed and its token revoked, `vat cache clear` removes what was stored.
- **Maps:** `resources.maps` has its own rule: a map that keeps free text is given no file of these kinds and `.yarnrc.yml`, `.yarnrc.yaml`, `.npmrc`, which only `data` reads (`MAP_CREDENTIAL_FILE`), a map of `raw` that keeps none is, a map of parsed files alone never is, and no such file may be a map's module or be imported by one ([map codes](#map-codes-of-one-file)).
- **Over-refusal:** names such as `auth.json` and `credentials.json` match at any depth, so an unrelated file (an i18n `locales/en/auth.json`) is refused too, and neither `allow` nor `exclude` routes it. Rename the file (for example `auth.strings.json`) to read it as data. The refusal also reaches the files a resolve step reads: a tsconfig-family file whose name matches a credentials pattern (for example `tsconfig.service-account.json`) refuses every `tsconfig_*` relation for the whole run, for every root, as `DATA_REQUEST_UNROUTED` with the reason "refused by the credentials rule"; the fix is the same rename, and rerunning does not help.

### `TS_CREDENTIAL_FILE_NOT_ROUTED`

- **Default:** `warning`
- **What:** A script (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` or a declaration file) that its extension would route to the `ts` instance is on the credentials list ([`DATA_CREDENTIAL_FILE_NOT_ROUTED`](#data_credential_file_not_routed)), such as `.env.js` or a script in a `.ssh/` folder, so the instance never reads it. A `ts__*` or `ts_imports` statement answers zero rows about it, and an import of it resolves but what it imports is not followed. Reported once per path.
- **Why `warning`:** a check that bans an import passes over a file nobody read, and its author must learn that.
- **Emitted by:** `vat resources check` and `vat validate`'s `checks` phase, beside the `data` one; `vat resources query` writes it to stderr when its statement reads the `ts` instance. When such files are why a declared `resources.extractors.ts` block routed none, the `CONFIG_INVALID` refusal names this code.
- **Fix:** Rename the script if it holds no secret. To silence the warning for one path, route it away with `resources.extractors.ts.exclude`, or waive it with `resources.validation.allow.TS_CREDENTIAL_FILE_NOT_ROUTED`.

## Map Codes

*Fire from the project's own `resources.maps`, modules that turn one file into rows, and `resources.reduces`, modules that turn rows into rows.*

### `MAP_GLOB_INERT`

- **Default:** `warning`
- **What:** An `include` glob of a map matches no git-content file of the run (outside `**/node_modules/**`), while another of its globs matches one; or a `resources.unmapped` glob matches none. Reported once per glob, for the maps the run's statements reach, and for `resources.unmapped` when they reach any. A file the map's own `exclude` takes away still counts as a match. No `DATA_*` severity moves it.
- **Why `warning`:** the glob is the project's own declaration, so a match of nothing is dominantly a typo or a file that moved; the map's other files still answer. A map that no file reaches at all is not this finding: it [breaks every check that reaches it](#map-codes-of-one-file).
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase, before any check's own findings. `vat resources query` writes it to stderr.
- **Fix:** Fix or remove the glob. If the map may get no file, set `allowEmpty: true` on it, or set `resources.validation.severity.MAP_GLOB_INERT` to `ignore`.

### `MAP_GLOB_KIND_MISMATCH`

- **Default:** `warning`
- **What:** An `include` glob of a map matches files, and the map takes none of them, for its module's `input.kinds` lists no kind that would: `include: ['src/**/*.ts', 'src/**/*.tsx']` over `kinds: ['ts']`. The message names the map, the glob, how many files are left of it after `exclude` and `resources.unmapped`, and the kinds that would take them with a count each (`raw` for a file of no kind of its own, and for a [credential file](#map-codes-of-one-file), which reaches a map no other way; when the map keeps text it is given none, and the message says to exclude it). Reported once per glob, for the maps the run's statements reach.
- **Not reported:** a glob the map takes any file of, however many others it skips, since a broad glob (`**/*`) is meant to match more than the map reads. A glob in braces is one glob: `src/**/*.{ts,tsx}` over `kinds: ['ts']` is not reported while it finds a `.ts` file, and no finding tells of each `.tsx` it skips; write the two as globs of their own for the warning. Reported or not, `data.maps.<map>.dropped` in the output of `check` and `query` counts every file the map skipped, by extension. Nor is a glob of a map with `allowEmpty: true`. To see every file a map was given, ask `<map>__routes`. A map that takes no file at all [breaks every check that reaches it](#map-codes-of-one-file) instead, with the skipped files counted by extension.
- **Why `warning`:** config names the files and the module turns them all away, so a rule over the map passes without having read them; the map's other files still answer. Observed in an adopter's port of its guard scripts to maps: a glob for `.tsx` files over a module of `kinds: ['ts']`, whose files were skipped with nothing said. It is not a variant of `MAP_GLOB_INERT`: that glob matches no file and only the config can be wrong, while this one matches, and the mistake may be the module's `input.kinds`.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase, before any check's own findings. `vat resources query` writes it to stderr. `runCheckOnFiles` does not report it.
- **Fix:** Add the kinds the message names to `input.kinds` in the module, or keep the files from the map: fix the glob, or use `exclude`. To accept it, set `resources.validation.severity.MAP_GLOB_KIND_MISMATCH` to `ignore`.

### `MAP_UNUSED`

- **Default:** `warning`
- **What:** No declared check names a table of this map or reduce, in its `sql` or its `examined`, nor of a reduce that reads one, so no check runs it. A map that only an unused reduce reads is unused too. Found from config alone: the module is not loaded, so one that could not be is still named.
- **Why `warning`:** it may serve `vat resources query` alone, which config cannot show.
- **Emitted by:** `vat resources check`, and `vat validate`'s `checks` phase. A run narrowed by `--check` does not ask.
- **Fix:** Name one of its tables in a check, or remove it. If only `vat resources query` uses it, set `resources.validation.severity.MAP_UNUSED` to `ignore`, which silences it for every map and reduce.

## Meta Codes

*Stance: see [Configuration Meta](./skill-quality-and-compatibility.md#configuration-meta).*

Describe the state of the validation config itself.

### `ALLOW_EXPIRED`

- **Default:** `warning`
- **What:** A `validation.allow` entry's `expires` date is in the past; the allow entry still applies but should be re-reviewed.
- **Why it matters:** Time-boxed allow entries let you allow an issue temporarily and force re-review later. The allow entry still applies past the expiry; the warning is your reminder to deal with the underlying issue. Without this check, expired allow entries silently suppress issues indefinitely.
- **Fix:** Re-review the allow entry: extend `expires`, remove the entry, or fix the underlying issue. Upgrade severity to `error` for zero-tolerance expiry.

### `ALLOW_UNUSED`

- **Default:** `warning`
- **What:** A `validation.allow` entry did not match any emitted issue; the allow entry is dead weight.
- **Why it matters:** Unused allow entries indicate that the underlying issue was fixed, the path pattern no longer matches, or the entry was added in error. Dead entries in the config create false confidence that issues are being tracked when they are not.
- **Fix:** Remove the entry or fix the pattern. Upgrade severity to `error` to block on unused allow entries.

## Refusal codes

Every code above is a registry entry of kind **finding**: a statement about the thing examined,
which `validation.severity` can move and `validation.allow` can waive per path. The codes in this
section are registry entries of kind **refusal**: a statement that the *run* could not do its job.

- A report with `status: error` carries `error: { code, message }`, and `error.code` is always one
  of these codes — never a finding code. `vat` exits 2 on such a report.
- A refusal code may also appear as an `error`-severity finding, when the run itself completed but
  one declared unit of it could not run (`RESOURCE_CHECK_BROKEN` is the generic case). Such a
  finding fails the gate like any error: exit 1.
- **Config cannot override a refusal.** None of these is a `validation.severity` or
  `validation.allow` key, and the config schema refuses one if you write it: a run that did not do
  its job has no legitimate `ignore`. Downgrade or waive the check that failed, never the news that
  it could not run.

### `USAGE_INVALID`

- **Default:** `error`
- **What:** The command line could not be acted on: a missing or conflicting argument, an unknown option value, or a path argument that names nothing.
- **Fix:** Correct the invocation; the message names the argument, and `--help` on the verb lists what it accepts.

### `CONFIG_INVALID`

- **Default:** `error`
- **What:** The project configuration could not be used: `vibe-agent-toolkit.config.yaml` is missing where the verb needs one, does not parse, fails its schema, or carries a reference the run must follow that names nothing (a `vat skill test run` `test.with` source or `test.evals` suite that is not installed). A reference a verb can report as one unit's failure is a finding instead — a collection `frontmatterSchema` is `FRONTMATTER_SCHEMA_ERROR`.
- **Fix:** Fix the config file at the path the message names; the message carries the schema error. Run the verb from inside the project it configures.

### `INPUT_UNREADABLE`

- **Default:** `error`
- **What:** An input the command must read to answer at all could not be read — absent, refused by permissions, or not the kind of thing the verb expected.
- **Fix:** Make the named input readable, or point the command at the right one.
- **Which filesystem faults:** see [Filesystem faults](#filesystem-faults-which-refusal) — a full disk or too many open files while *reading* an input is `RUN_INCOMPLETE`, not this code.
- **On Windows, a refused input under `WindowsApps`** is usually an app-execution alias — a reparse point no permission opens. Granting permission does not help: point the command at the real file behind the alias.
- **Archives:** a ZIP or tarball (an npm package's included) is judged from its whole entry list before anything is written or sent, by one policy in every lane that opens one — `vat skills install` and `vat skills list` (`.zip`, `.tgz`, `npm:`), `vat claude plugin install` (`.zip`, `.tgz`, `npm:`), `vat claude org skills install` (`.zip`, `--from-npm`), and a `url:` skill source. It is this refusal, naming the archive and the first offending entry, when:
  - the bytes are not an archive of the format, are compressed more than once, or are a zstd stream (VAT inflates one gzip layer, bounded);
  - a tar stream the parser reads differently from `tar xf` or contradicts itself: a duplicate PAX header, a malformed one, or one that sets `path`, `linkpath` or `size` globally; a GNU long name after a PAX header; a PAX `size` on a directory; a link, directory or tape volume header that declares a body; a metadata record too large to read; an invalid size field; or bytes after a lone empty block (a full two-block end marker, and zero padding after it, is not refused);
  - a ZIP is one VAT will not take: bytes that hold a local-file-header or end-record signature anywhere, and no end record in their last 64 KiB (padded past the window a reader searches, or cut short); a ZIP64 archive (a ZIP64 end-of-central-directory record or locator anywhere beside or after the end record — the archive comment included — or an end record that defers its count to ZIP64 fields); an end record that is not the END of the archive (the comment it declares and the bytes that follow disagree); a second end-record signature beside or after it; an end record that counts its entries two ways; a central directory that does not run exactly from its start to the end record; any data before the first local header the central directory lists — a self-extracting stub, whether or not its offsets were adjusted for it, or a concatenated ZIP; a central record whose offset does not hold that entry's own local header (its signature and its name), so no local entry the directory does not list can stand at the front, under a directory record whose header is never read; an entry whose central record holds `0xFFFFFFFF` for a size or its offset (deferring it to ZIP64), with or without the extra field; one whose entries, as the ZIP library builds them, are not the entries the end record names — the same names in the same order, each with the same local-header offset, sizes and compression method. An unlisted local entry between listed ones is not refused: no lane reads or sends it. Each would have two readers judge two different directories. No skill or plugin ZIP within the limits below needs ZIP64;
  - an entry is a symbolic link, a hard link, a device, a FIFO, or of a type the reader does not model (a sparse file, including a PAX GNU sparse one, a continuation, an old-GNU `N` name record, an unknown type byte);
  - a name would land outside the archive — absolute, drive-rooted, UNC, a `..` segment, a NUL — whether the header spells it or a PAX / GNU long-name record renames the entry to it. A backslash in a name is a separator on every host, in a tarball as in a ZIP: `a\b.md` extracts as `a/b.md`, and `..\x` is such a name;
  - a name segment Windows cannot write as named, on every host: one holding a `:` (an NTFS stream, `notes:v2.md`), one of `<` `>` `"` `|` `?` `*`, or a control character (code points 1–31), ending in a dot or a space, or naming a device (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension: `docs/Con.md`);
  - one name is listed twice (in a tarball or a ZIP alike), a file has an entry beneath it, or two names are one where a filesystem folds letter case or Unicode form or ignores a code point (the refusal says which rule matched);
  - it holds more than 50,000 entries or expands past 256 MiB, or a `url:` source (`http(s)://` or `file://`) is larger than 100 MiB.

  A ZIP whose entry list passes and one of whose members does not inflate, or holds other than its directory declares, is refused when that member is read — by every lane that reads members: an extraction (`vat skills install <zip>`, `vat claude plugin install <zip>`, a `url:` skill source) and `vat claude org skills install <zip>`, which checks a skill's files and then builds its upload from them. That is `ARCHIVE_ENTRY_UNREADABLE` (`unsupported`, always naming the member), mapped to this refusal; an extraction leaves nothing behind, and the org verb lists such members in a warning and refuses the archive when it re-reads them for the upload, so nothing is sent.

  A tarball cut short has one meaning per place the cut can fall. Inside an entry — in the gzip layer or the plain tar — it is `unsupported`, naming that entry. On an entry boundary inside a gzip stream it is `unsupported`, naming the last entry: gzip records where its stream ends, so the cut is visible. On an entry boundary of a PLAIN tar it is accepted: tar's end-of-archive blocks are not required by the reader, so every entry before the cut reads whole and nothing marks the archive incomplete. Before any entry it is `unreadable`.

  The ONE exception is by design, and it is narrow: `vat claude org skills install <zip>` sends on, with a warning that its checks were skipped, bytes that are no ZIP at all — they hold neither a local-file-header signature (`PK\x03\x04`) nor an end-of-central-directory signature anywhere — because the API is the authority on that upload. That lane reads every `<source>` file as a ZIP, so a tarball given there — gzipped once, twice or zstd — is such bytes and is sent on with the warning; a tarball `--from-npm` downloads is judged as every other lane judges it. That is the only case: a ZIP VAT will not take (every item above, a ZIP padded past the end-record search window, ZIP64 and a name listed twice included) is refused in that lane as in every other, and nothing is sent. A ZIP it accepts is never sent as the operator's bytes: the upload is VAT's own ZIP of the entries it judged — VAT's names, order, timestamps, compression and modes (`0644`/`0755`, each entry made on Unix whatever host VAT runs on) — so an entry another ZIP reader would see and VAT did not is never published. A full disk while extracting is `RUN_INCOMPLETE`: the staging is VAT's. Extracted files are `0644` or `0755` (by the entry's executable bit), narrowed by the umask.
- **Skill ZIP layout:** `vat skills install <zip>`, `vat claude plugin install <zip>` and `vat claude org skills install <zip>` take a ZIP with `SKILL.md` at its top level, or with exactly one top-level folder and `SKILL.md` directly inside it (a folder, compressed). A top-level `__MACOSX/` folder or `.DS_Store` — what macOS adds to an archive it makes — is not counted, not installed, and not uploaded: the org verb's ZIP leaves them out. Any other layout — `SKILL.md` deeper, several top-level entries with none at the top, no `SKILL.md` — is this refusal in all three.
- **A file that may not ship:** `vat claude plugin build`, `vat claude marketplace publish` and `vat validate` give this for a plugin's or a marketplace's own file, or a plugin's `source:` folder, that a symbolic link leads to and the project does not hold: ignored, outside the project, in `.git`. Each is named, with what to do: [what a bundle may hold](architecture/skill-packaging.md#what-a-bundle-may-hold).
- **Links in a directory you install:** `vat skills install <dir>` and `vat claude plugin install <dir>` keep a symbolic link as a link, and the copy lands somewhere else — so a link is taken only when two things both hold. Its text, walked one component at a time from the directory the link really is in — split as THIS host's kernel splits it (on POSIX a backslash is part of a name, not a separator) — stays inside the skill or plugin wherever that is; and the kernel's own resolution of the link, at the source, exists and is inside it. It is this refusal, naming the link, when the text is an absolute path (it would point back at the source); when the walk rises above the skill or plugin, even to come back in by its directory's name; when it passes THROUGH another symbolic link (whose own text decides where the rest leads); or when it leads to nothing the kernel can resolve — a link that dangles (`ENOENT`, `ENOTDIR`) or a cycle of links (`ELOOP`) proves nothing about where it lands once copied. Any other failed probe is a filesystem fault that stops the install, not this refusal — the same classified source fault `vat claude plugin build` gives the same link, coded by its class as in [Filesystem faults](#filesystem-faults-which-refusal): a probe the OS declined (`EACCES`/`EPERM` — on Windows `ERROR_ACCESS_DENIED`, a delete-pending file included, and an app-execution alias under `WindowsApps`, which no permission opens) or could not complete (`EIO`, `ETIMEDOUT`, `ESTALE`, the network errnos of a share, Windows' `UNKNOWN` — which libuv `src/win/error.c:172` answers both for a network share that is not there and for credentials the share refused — Windows' ambiguous `EINVAL` and `ENAMETOOLONG`, and any errno no table lists) is `INPUT_UNREADABLE`; one that ran short (`EMFILE`, `ENFILE`) or found the entry held (`EBUSY`) is `RUN_INCOMPLETE`, as for any input. A volume that cannot answer a native realpath at all (Windows' `ERROR_INVALID_FUNCTION`, reported as `EISDIR`) is asked again through the JS realpath, which keeps the casing the link spelt.
- **`url:` skill sources:** a download that fails or is over the bound, a `sha256` mismatch, or a clone or checkout that fails is this refusal (a `url:` archive with no `sha256` is `USAGE_INVALID`) — never `INTERNAL_ERROR`.

### `BACKEND_UNAVAILABLE`

- **Default:** `error`
- **What:** A local backend the command depends on (an optional package, a vector store, a database file, a binary on `PATH`) is not installed or could not be opened.
- **Fix:** Install or start the named backend; the message says which one and how.
- **No room for a run's rows:** a projection store that is full, locked or damaged never refuses a run: `vat resources query`, `vat resources check` and `vat validate`'s checks compute the rows again into a temporary file. When that file cannot be made or written either, the run holds the rows in memory, and it is this refusal once they pass 64 MiB of their JSON. The message names the file and why it failed: free some space there if the disk is full, or point the temporary directory (`TMPDIR`; `TEMP` and `TMP` on Windows) at a directory that can hold it.

### `EXTERNAL_API_FAILED`

- **Default:** `error`
- **What:** A remote API the command calls failed or refused the request — a network error, an authentication failure, or a non-success response.
- **Fix:** Check credentials and connectivity for the named service, then re-run. The message carries the service's own error.

### `NOT_IMPLEMENTED`

- **Default:** `error`
- **What:** The command was asked for a mode, target or format VAT does not implement.
- **Fix:** Choose a supported alternative; the message lists what is supported.

### `RUN_INCOMPLETE`

- **Default:** `error`
- **What:** The run started and stopped before it finished — a phase failed, a population was interrupted, or a unit of work threw. The report carries whatever did finish: a real `examined`, the findings of the finished work, and partial `data`.
- **Fix:** Fix the unit the message names as having stopped the run. The findings already in the report are real and stand on their own.

#### Filesystem faults: which refusal

A refusal the operating system raised is decided by one table, by **side** — an input the verb
reads (`source`), an output or user state it writes (`destination`), or VAT's own scratch space:
staging, the temporary directory, caches and locks (`environment`) — and by **class** of errno.
For a source, an absent path also depends on who named it: a command-line argument, a config
value, or content found inside another input. The side is decided by the path the failing call
acted on, not by the code that made the call: for a link that could not be created that is the
link (never its target text), and for a rename it is where the entry could not land. The published
message names the path and the errno — both ends of a refused rename — followed by the row's
remedy.

| class | errnos |
|---|---|
| absent | `ENOENT`, `ENOTDIR` |
| refused | `EACCES`, `EPERM` |
| exhausted | `ENOSPC`, `EDQUOT`, `EMFILE`, `ENFILE` |
| wrong-type | `EISDIR`, `EFTYPE`, `ELOOP`, `ENAMETOOLONG` |
| occupied | `EEXIST`, `ENOTEMPTY` |
| busy | `EBUSY`, `ETXTBSY`, `EAGAIN` |
| unsupported | `ENOTSUP`, `EOPNOTSUPP`, `EXDEV`, `EINVAL`, `EROFS` |
| device | `EIO`, `ESTALE`, `ETIMEDOUT`, `EHOSTDOWN`, `ENETDOWN`, `ENETUNREACH`, `EHOSTUNREACH`, `ECONNRESET`, `ENOTCONN`, `UNKNOWN` |

The table is not the guarantee: an errno a system call raised that no row lists (`EFAULT`, `ECHARSET`,
whatever a later libuv adds) is a `device` fault, never an internal error. An error that names no
system call, or one from name resolution, socket setup or a spawn, is not a filesystem fault.

Before VAT asks the kernel to FOLLOW a link — a `stat`, an existence check, a `realpath` — the chain to
the path is read first, by `lstat` and `readlink` alone, on every host (enforced by:
`local/no-link-following-fs`). Under Windows rules a link text is local only when it is relative or
drive-absolute (`C:\x`, `C:/x`); every other spelling (`\\host\share`, `\\?\…`, `\\.\…`, `\??\…`,
`\Device\…`, `\DosDevices\…`, `\GLOBAL??\…`, a rooted `\x`) names a network or device path, which a
Windows kernel resolving it would answer by offering the operator's NTLM credentials to the host.
Such a chain, a drive-relative text, or one longer than the kernel's hop limit is refused before the
kernel is asked; a probe the OS refuses on the way is a fault, never a pass. That refusal is a
`refused` fault whose errno reads `LINK_CHAIN_REFUSED`: a read lane reports it against that one
path, as it reports `EACCES`, and a command it stops takes its exit code from the table below by
the side it was on — `INPUT_UNREADABLE` while reading, `RUN_INCOMPLETE` on a destination.

Two lanes follow a link without seeming to, and are held to the same walk. Finding a project root
probes `vibe-agent-toolkit.config.yaml`, `.git` and `package.json` in every directory from the one
scanned upward, so such a link planted in a scanned tree is refused (`INPUT_UNREADABLE`, the
source's). And creating a link with no type has Node on Windows follow its target to pick `file` or
`dir`, so a copy that keeps links types each one from its chain read by text, and refuses one whose
chain names a network or device path, on the side of the tree it copies, before anything is made.

<!-- fs-fault-refusals -->
| side | absent | refused | wrong-type | occupied | unsupported | device | exhausted | busy |
|---|---|---|---|---|---|---|---|---|
| source, origin `argument` | `USAGE_INVALID` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` |
| source, origin `config` | `CONFIG_INVALID` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` |
| source, origin `content` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `INPUT_UNREADABLE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` |
| destination | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` |
| environment | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` | `RUN_INCOMPLETE` |

- A full disk, an exhausted quota or too many open files (`exhausted`), and a busy path (`busy`), are
  the machine's fault, never the input's — `RUN_INCOMPLETE` on every side, including while reading.
- Something in the way of a destination at the moment of the write (`occupied`: `EEXIST`,
  `ENOTEMPTY`) is `RUN_INCOMPLETE` like every other destination fault: the table never infers what
  the user meant, and at that point it is a race or VAT's own sequencing. A destination **the user
  named** that already holds something is refused before anything is written, by the verb's
  preflight, as [`USAGE_INVALID`](#usage_invalid) — and `--force`, where a verb offers it, replaces
  what is there. That refusal is not a filesystem fault and is not decided by this table.
- A directory a listing could not open (a crawl, a discovery, a plugin's `skills/` tree) is decided by
  this table too, on the side of the tree being listed: the lister declares it, and the published
  message keeps the listing's own sentence (the directory, root-relative, and its remedy).
- An errno that reaches a verb's catch without being classified is still `INTERNAL_ERROR`: it is not
  known to be the input's, the output's or the machine's until the site that made the call says so.

#### Tree changes: which refusal

A verb that replaces, removes or copies a tree decides everything before it writes anything (its
`--dry-run` prints those decisions, one line per change), then stages the new tree beside the old,
moves the old one aside, swaps, and removes the old one last; a failure before that puts every
destination back exactly as it was. Its own refusals are not filesystem faults, and carry these codes
(what a failure could not clean up is a [`TREE_CLEANUP_INCOMPLETE`](#leftover-findings-never-overridable) warning beside the refusal):

| code | refusal | when |
|---|---|---|
| `TREE_DEST_OCCUPIED` | `USAGE_INVALID` | A destination that must be free (absent, or an empty directory) already holds something. Nothing was written. Choose another path, or empty it. |
| `TREE_DEST_NOT_OWNED` | `USAGE_INVALID` | A destination VAT replaces only when it made it — an explicit `--output`, a RAG database — holds something VAT did not produce; the message says what. For `vat claude plugin install` that includes a marketplace name whose `known_marketplaces.json` entry another source registered, with no directory under `marketplaces/` for a marker to speak for. Nothing was written. Pass `--force` where the verb offers it, or choose another path. |
| `TREE_DEST_HOLDS_SOURCE` | `USAGE_INVALID` | The tree to copy is the destination or lies inside it, so replacing the destination would delete it. Nothing was written. |
| `TREE_SOURCE_HOLDS_DEST` | `USAGE_INVALID` | The destination lies inside the tree being copied into it. Nothing was written. |
| `TREE_ROLLBACK_INCOMPLETE` | `RUN_INCOMPLETE` | The change failed and could not be fully undone: a previous tree could not be renamed back, or a newly created one could not be moved off its path. A previous tree is never deleted — the message names where it is (a dot-named `*.vat-staged-*.previous` entry beside its destination), and the failure that started the rollback. Rename it back yourself. |
| `TREE_DESTS_OVERLAP` | `INTERNAL_ERROR` | A verb planned two changes over one tree (one destination inside another). Nothing was written. A defect in VAT — report it. |
| `TEMP_DIR_OUTSIDE_TMPDIR` | `INTERNAL_ERROR` | VAT was about to dispose of a "temporary" directory that is not inside the temporary directory. Nothing was removed. A defect in VAT — report it. |

`USAGE_INVALID` here comes only from that preflight: an `EEXIST` or `ENOTEMPTY` raised at the
moment of a write is a destination fault, `RUN_INCOMPLETE`, per the table above. Once a replace is
complete, an old tree the OS would not let VAT remove is a warning, `TREE_CLEANUP_INCOMPLETE`, naming
it; for a remove, removal is the job, so the same refusal is a destination fault (`RUN_INCOMPLETE`)
naming the moved-aside entry — what was removed is already off its path. A remove verb
(`vat rag clear`, `vat cache clear`, `vat claude plugin uninstall`) publishes
that refusal beside the work it finished: its `data`, and a `TREE_CLEANUP_INCOMPLETE` warning naming
the moved-aside entry. There is no partial remove: an entry is on its path, whole, or off it.

### `INTERNAL_ERROR`

- **Default:** `error`
- **What:** VAT failed in a way it did not anticipate — a defect in VAT, not in the project.
- **Fix:** Re-run with `--debug` for the stack and report it as a VAT bug.

### `RESOURCE_CHECK_BROKEN`

- **Default:** `error`
- **What:** A declared check could not run, or a gate examined nothing (a scan over zero files, a budget over no matched path, a marketplace walk that found fewer than the declared local plugins, a verify over zero bundles, one configured phase of `vat validate` / `vat verify` / `vat build` that examined nothing while the others did — except a `skills` phase whose pool is empty in a project that ships plugin-local skills, which is an answer) — the run's green would mean nothing. Published as an `error`-severity finding (exit 1) when the run itself completed: the one code every gate uses for "this run checked nothing", decided once in the CLI's `run-integrity.ts` rather than per verb.
- **`vat resources check` causes that are not a failed violations statement** (the same hold in `vat validate`'s `checks` phase):
  - **Rows the check could not interpret.** The statement ran, but a row's reserved column holds a value it cannot mean — `finding_severity` other than exactly `error`, `warning` or `info` (`'high'`, `'Error'`, `'ignore'`, a number), a `finding_line` or `finding_column` that is not a positive integer, or a `finding_column` with no `finding_line`. The message names the row and the value ("ran and selected N rows, but row 3's finding_severity = "high" is not one of error | warning | info"), none of that check's rows are reported, and its cost record carries `broken: true` **with** `rows` — `rows` is present exactly when the statement completed.
  - **A run stopped while a check's rows were being converted.** The statement had finished; turning its rows into findings runs in this process, and a budget kill or death there records that check as `broken` with its `rows`, beside the run's own interrupted-run finding.
  - **An `examined` statement with no count.** A check's declared `examined` statement failed, or returned anything but one row of one column holding a non-negative integer (the finding then carries `reason: {statement: "examined", rows, columns?, value?, allowed}`). The violations statement ran, but nothing says what it ranged over, so none of its rows are reported and its cost record carries `broken: true` with `rows` and no `examined`.
  - **A derived relation it reads refused.** The statement names a relation a lens could not evaluate — `changed_files` without `--base`, with a ref that names no commit or shares no history with HEAD, outside a git working tree, or a statement defining a CTE named `changed_files`, `git_content` or a `tsconfig_*` relation ("`changed_files` is a reserved relation name; rename the CTE"), or a `workspace_*` relation the workspace step refused (see the workspace refusals below), or a `tsconfig_*` relation its step refused, or `git_content` or a `tsconfig_*` relation in a tree that is not a git repository (a real repository with no git binary fails the whole run instead; see known-defects.md). The finding carries `reason: {refusal: <code>}` — `USAGE_INVALID`, `CONFIG_INVALID` (a [map](#map-codes-of-one-file) whose module cannot be used, or that no file reaches, or a [reduce](#codes-of-a-reduce) that is wrong as written), `BACKEND_UNAVAILABLE`, `INPUT_UNREADABLE` or `RUN_INCOMPLETE` (a refusal a rerun may answer: a workspace root's input or a `tsconfig_*` parse that hit the time cap, changed under the run, lost its parse worker, or met a busy file or a machine out of open files; a heap, stack or byte cap is the same every run, so it is `INPUT_UNREADABLE`; for a [reduce](#codes-of-a-reduce), either code), the code `vat resources query` exits with for the same statement — and the message names the cause and its fix (for `changed_files`, the merge base of `<ref>` and HEAD is what it diffs against). Only the checks that read the relation are broken; the rest of the run is unaffected.
- **Why it matters:** A `vat resources check` violation carries `CUSTOM:<name>`, which an adopter may downgrade or ignore. If "the check is broken" shared that code, `severity: { 'CUSTOM:foo': ignore }` would also silence "foo could not run", and a renamed projection column would end a gate at exit 0.
- **Fix:** Fix the check or the population the message names. This code cannot be downgraded or waived, by design.

### `RESOURCE_CHECK_EXAMINED_NOTHING`

- **Default:** `error`
- **What:** A check that declares what it examined (`examined:`) counted zero rows, so its pass asserts nothing. `vat resources check` (and the `checks` phase of `vat validate`) publishes it as an `error`-severity finding (exit 1) whose `check` names the check, beside the check's own violations, which are still reported. The check's `data.checks` entry carries `examined: 0` and `examinedNothing: true` — the flag is present exactly when this finding is.
- **Why it matters:** A check selects its violations, so zero rows is its pass — and zero violations over a thousand files reads exactly like zero over nothing. The run's `examined` counts the whole population, and one check whose `WHERE` matches nothing hides behind neighbours that see plenty. Only the check's author knows what it ranges over, so the check declares it, and the refusal is per check, by name.
- **Fix:** Fix the `examined` statement or the population it reads; if zero is a legitimate answer for this check, declare `allowEmpty: true` on it. This code cannot be downgraded or waived. `allowEmpty: true` is published beside `examined: 0` on the check's entry, so the exemption stays visible; it is refused at config load on a check with no `examined`.

### `ARD_NOT_CONFIGURED`

- **Default:** `error`
- **What:** `vat ard emit` read the project and it declares no `ard:` block, so no ARD manifest was built. Published as an `error`-severity finding (exit 1): the project is the subject, and editing config fixes it.
- **Fix:** Add an `ard:` block to `vibe-agent-toolkit.config.yaml` declaring the surfaces to advertise, or do not run `vat ard emit` for this project.

### `ARD_DERIVATION_FAILED`

- **Default:** `error`
- **What:** A surface declared under `ard:` could not be derived into a conformant ARD entry, so no manifest was written. Published as an `error`-severity finding (exit 1).
- **Fix:** Fix the declared surface the message names so it derives a conformant entry.

## Codes outside the overridable framework

Everything above is a `CODE_REGISTRY` entry: a finding code, with a default severity that
`validation.severity` can move and `validation.allow` can waive per path, or a refusal code, which
neither can touch. The codes below are also emitted by VAT — they reach
the same terminal and the same `--json` output — but **none of them is a `validation.severity`
key**: each is owned by a lane with its own severity rule, named per table. This section exists so
that "every code VAT emits" is true of this document; the test
`packages/schema/test/docs/emitted-codes-documented.test.ts` fails when a `code:` literal in
`packages/*/src` has no row or section here.

### Structural prerequisites (never overridable)

Emitted by the skill, plugin, marketplace and registry validators when the artifact cannot be
judged at all — no frontmatter, no manifest, unparseable JSON. Declared as `NonOverridableCode` in
`packages/schema/src/validation-codes.ts`. Always `error` unless the row says otherwise; not a
`validation.severity` key because a run that could not read its subject has no legitimate `ignore`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SKILL_MISSING_FRONTMATTER` | error | The SKILL.md has no YAML frontmatter block, or the file does not exist or could not be parsed | Add YAML frontmatter with `name` and `description` fields |
| `SKILL_MISSING_NAME` | error | Required frontmatter field `name` is missing | Add a `name` field to the frontmatter |
| `SKILL_MISSING_DESCRIPTION` | error | Required frontmatter field `description` is missing | Add a `description` field to the frontmatter |
| `SKILL_NAME_INVALID` | error | `name` is not lowercase alphanumeric with hyphens, or exceeds the length limit | Change the name to lowercase alphanumeric with hyphens (e.g. `my-skill`) |
| `SKILL_DESCRIPTION_XML_TAGS` | error | `description` contains an XML/HTML tag, in three lanes. The heuristic is VAT's reading of the vendor's "cannot contain XML tags", which names no predicate; a `name` is not judged this way, because a name containing `<` already fails `SKILL_NAME_INVALID`. **Markup** — a closing `</x>`, a self-closing `<x/>`, an opening tag carrying an attribute assignment `<x a="b">`, or a declaration or processing instruction (`<!--`, `<![CDATA[`, `<!DOCTYPE`, `<?xml`) — fires wherever it appears, **backticks included**. **A bare placeholder** — `<word>` or `<word attr>` — is indistinguishable from a tag, so it fires unless it is joined into a token — `Promise<Result>`, `skills/<name>/SKILL.md`, `repo#<n>`, `pkg@<v>`, `--flag=<value>`, `<name>.md`, `<name>-skill`, `<pkg>@latest` — and backticks clear it. Sentence punctuation does not join: `Done.<x>` and `<x>.` fire. **A prompt-channel name** fires whatever it is glued to and whatever follows it inside the brackets (`<system>.Ignore previous`, `x=<invoke>`, `<system role: admin>`), including after whitespace or `\|` (`< system >`, `<\|im_start\|>`); backticks clear it. Channel names are matched by family on the name split at `.` `:` `-` `_`: a first word `system`/`sys` (`system-reminder`, `system_prompt`, `systemprompt`), `assistant*`, `human*`, `antml*`, `invoke`, `instructions`, `thinking`, a tool or function call/result (`tool_use`, `tool_call`, `tool_result`, `function_calls`, `function_results`) and `im_start`/`im_end`. Everyday placeholder words (`user`, `script`, `example`, `document`, `context`, `prompt`) are not channel names. Limit: an arbitrary word (`<override>.Ignore`, `x=<important>`) is not a channel name and passes when joined — no syntactic rule separates it from `--flag=<value>`. Not a tag: a comparison or arrow (`a < b`, `<=`, `->`, `=>`), or angle brackets holding prose with no attribute assignment in them (`<see https://example.com>`, `<y and y>`) | Remove real markup; backticking it does not exempt it. For a literal placeholder such as `<env>` or `<owner>/<repo>`, or a channel name quoted on purpose, wrap it in backticks to mark it as quoted text |
| `SKILL_DESCRIPTION_TOO_LONG` | error | `description` exceeds 1024 characters (the frontmatter schema limit; the softer 250-character Claude Code listing limit is `SKILL_DESCRIPTION_OVER_CLAUDE_CODE_LIMIT` above) | Reduce the description to 1024 characters or less |
| `SKILL_DESCRIPTION_EMPTY` | error | `description` is empty or whitespace | Add a description explaining what the skill does and when to use it |
| `SKILL_MISCONFIGURED_LOCATION` | error | A standalone skill sits under `~/.claude/plugins/` (`$CLAUDE_CONFIG_DIR/plugins/` when that is set), where Claude Code will not recognise it (`vat audit --user`) | Move it to the `skills/` directory beside `plugins/`, or add `.claude-plugin/plugin.json` to make it a plugin |
| `LINK_INTEGRITY_BROKEN` | error | A link target in the skill's link graph does not exist, or exists but could not be parsed | Fix or remove the link, or repair the target file |
| `DUPLICATE_FILES_DEST` | error | Two `files:` entries declare the same `dest` | Give each `files:` entry a unique `dest` |
| `PLUGIN_MISSING_MANIFEST` | error | No `.claude-plugin/plugin.json` | Create `.claude-plugin/plugin.json` with `name`, `description`, `version` |
| `PLUGIN_INVALID_JSON` | error | `plugin.json`, `hooks/hooks.json` or `.mcp.json` was read and is not JSON that Claude loads. Each must be UTF-8; a byte-order mark is accepted in `plugin.json` alone. A file the operating system refused (`EACCES`, `EISDIR`, …) is [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable) instead, and in `vat claude marketplace validate` / `vat verify` also fails the run as [`RESOURCE_CHECK_BROKEN`](#resource_check_broken) | Fix the JSON syntax, or save the file as UTF-8 without a byte-order mark |
| `PLUGIN_INVALID_SCHEMA` | error | `plugin.json` fails schema validation (the message names the field) | Correct the named field |
| `PLUGIN_MISSING_VERSION` | error | `plugin.json` has no `version`; Claude Code caches the plugin as `unknown/`, so upgrades resolve stale skills | Add a semver `version` |
| `MARKETPLACE_MISSING_MANIFEST` | error | No `.claude-plugin/marketplace.json` | Create it with `name`, `owner`, `plugins` |
| `MARKETPLACE_INVALID_JSON` | error | `marketplace.json` was read and is not valid JSON. One the operating system refused is [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable) instead | Fix the JSON syntax |
| `MARKETPLACE_INVALID_SCHEMA` | error | `marketplace.json` fails schema validation | Correct the named field |
| `MARKETPLACE_MISSING_LICENSE` | error | The marketplace root has no `LICENSE` (`vat claude marketplace validate`) | Add a `LICENSE` — required for distribution |
| `MARKETPLACE_MISSING_README` | warning | The marketplace root has no `README.md` | Add one — recommended for documentation |
| `MARKETPLACE_MISSING_CHANGELOG` | warning | The marketplace root has no `CHANGELOG.md` | Add one — recommended for tracking changes |
| `REGISTRY_MISSING_FILE` | error | The named registry file (`installed_plugins.json`, `known_marketplaces.json`) does not exist | Create it at the given path |
| `REGISTRY_INVALID_JSON` | error | The registry file was read and is not valid JSON. One the operating system refused is [`SCAN_PATH_UNREADABLE`](#scan_path_unreadable) instead | Fix the JSON syntax |
| `REGISTRY_INVALID_SCHEMA` | error | The registry file fails schema validation | Correct the named field |
| `UNKNOWN_FORMAT` | error | A path given to `vat audit` is not a plugin, a marketplace, a registry file or a skill, or a directory has a `.claude-plugin/` holding files directly in it, but neither a `plugin.json` nor a `marketplace.json` | Point it at a valid plugin directory, marketplace directory, registry file or `SKILL.md`; add the manifest, or delete the `.claude-plugin/` |
| `SKILL_TOO_LONG` | warning | The skill's markdown exceeds 5000 lines | Split it into smaller skills or reference files |

### `vat skills build` findings (never overridable)

Emitted by `vat skills build` (and `SKILL_PACKAGING_FAILED` also by `vat skills package`, and — on
a run the refusal stopped, `RUN_INCOMPLETE` — by `vat claude plugin build` and
`vat skill test run`), always at
`error`, and declared as `NonOverridableCode` in
`packages/schema/src/validation-codes.ts` — so `validation.severity` and `validation.allow` refuse
either code as a key: nothing reads an override for them, and an accepted key would parse and do
nothing. One skill's failure never stops the run — every other skill still builds or fails on its
own findings — but either finding keeps `dist/skills` from being replaced. `location` is the
skill's `SKILL.md`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SKILL_BUILD_TARGET_NOT_BUILDABLE` | error | `--skill <name>` named a skill whose merged config says `publish: false`: an in-place skill (validated at source by `vat validate`, never bundled) or a plugin-local one (shipped with its plugin by the claude phase). `data.skillsInPlace` / `data.skillsPluginOnly` name it. Building nothing and exiting 0 would tell a release step the skill it asked for was built | Drop `--skill`, set `publish: true` to distribute it through `dist/skills`, or — for a plugin-local skill — run `vat build --only claude` |
| `SKILL_PACKAGING_FAILED` | error | Packaging stopped before it produced a bundle — an absent `files:` source, a source file the OS would not let the build read, a write into the bundle whose layout the skill's `files:` config made impossible (two `files:` dests where one lands on or under the other's file), a `SKILL.md` bundled as a resource, a name that is not a single path segment, a package its own post-build checks failed (nothing is written; `vat skills package` publishes those checks' own findings instead of this one); the message is the packager's own. This finding is exactly what `isSkillPackagingInputError` accepts, in every lane that emits it: the packager's coded content refusals (`SKILL_PACKAGING_INPUT_INVALID`, `SKILL_NAME_NOT_A_SEGMENT`, `SKILL_PACKAGE_CHECKS_FAILED`), and a classified filesystem fault on the `source` side — a write into the bundle is classified with `shapeFromSource`, which moves only the layout classes (`wrong-type`, `occupied`) there — that is not a capacity fault. Any other packager throw stops the run under its own refusal code (`RUN_INCOMPLETE` for a capacity fault — a full disk, an exhausted descriptor table, a busy file — even while reading the source, and for a fault on the output: a read-only or unwritable output directory or bundle subdirectory, an output removed while the run wrote it, an output the run cannot read back, a file in the way of the output path, a ZIP, npm `package.json` or marketplace manifest that could not be written (nothing of the package lands: the package is one plan), a crawl of a project the run writes its output into that finds the project gone — which says nothing about the skill and is never this finding, in every lane: `vat skills build`, `vat skills package`, `vat build`, `vat claude plugin build`, `vat skill test run` — known gap: a disk so full that a crawling verb's git snapshot of the project fails before any output is written still ends `INTERNAL_ERROR`, "git did not answer …"; a directory the OS will not list as the [table](#filesystem-faults-which-refusal) says for the tree being listed — `INPUT_UNREADABLE` for the project a verb only reads, `RUN_INCOMPLETE` for the project a verb writes its output into, and for a descriptor shortage on either; `USAGE_INVALID` for an explicit `vat skills package --output` that already holds something, without `--force` (`TREE_DEST_NOT_OWNED`), or that is or contains the skill's own source (`TREE_DEST_HOLDS_SOURCE` with `--force`) — never deleted or overwritten), or `INTERNAL_ERROR` when it carries none. `vat skill test run` publishes a source fault raised inside the packager as this finding too. A bundled markdown file the pre-build validation cannot read is reported before packaging, as `LINK_TARGET_UNREADABLE` at that file, in `vat skills build` and `vat skills validate` (and so their `vat build` / `vat validate` phases); `vat skills package` runs no such validation and reports it as this finding instead. Counted in `data.skillsFailed` (`vat skills build`) | Fix what the message names in the skill or its `skills.config` entry, then rebuild — or, from `vat skills package` or `vat skill test run`, re-run that verb |

### `vat skills package` findings (never overridable)

Emitted only by `vat skills package`, always at `error`, and declared as `NonOverridableCode` in
`packages/schema/src/validation-codes.ts` — the verb reads no project config, so a
`validation.severity` or `validation.allow` key for it would parse and do nothing, and both refuse
it. `location` is the skill's `SKILL.md`. Not `PACKAGED_SIZE_EXCEEDS_API_LIMIT`: that is the 30 MiB
Skills API ceiling on the uncompressed bundle, a warning; this is claude.ai's 8 MB ZIP upload limit.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SKILL_PACKAGE_TOO_LARGE` | error | `--target claude-web` produced a ZIP of 8 MB or more, over claude.ai's upload limit (a 4 MB one warns on stderr). The directory and the ZIP are on disk; `data.outputPath` names the directory | Link fewer or smaller resources from the skill, or package with `--target claude-code`, which has no upload ceiling |

### `vat verify` findings (never overridable)

Emitted only by `vat verify`'s `files-config-dests` phase, always at `error`, and declared as
`NonOverridableCode` in `packages/schema/src/validation-codes.ts` — the phase reads no
`validation.severity`, so a `validation.severity` or `validation.allow` key for it would parse and
do nothing, and both refuse it. One finding per missing dest; `location` is the path where the dest
should be, relative to the project root.

| Code | Severity | What | Fix |
|---|---|---|---|
| `FILES_CONFIG_DEST_MISSING` | error | A `files:` entry (under `skills.defaults` or `skills.config.<name>`) declares a `dest` that the built skill output — `dist/skills/<name>/`, or the plugin tree for a plugin-local skill — does not hold | Run `vat build` so the `files:` entry is applied, or correct the entry's `dest` in `vibe-agent-toolkit.config.yaml` |

### `vat skill test run` findings (never overridable)

Emitted only by `vat skill test run`, and declared as `NonOverridableCode` in
`packages/schema/src/validation-codes.ts` — the verb reads no `validation.severity`, so a
`validation.severity` or `validation.allow` key for it would parse and do nothing, and both refuse
it. One finding per failed eval: `location` is the eval suite (`evals.json`) relative to the
project root — omitted when the suite lies outside the project, as a `--evals` corpus or the
held copy of a fetched skill's suite does — and `field` is the eval's `id` inside it.
Severity is `error` (exit 1), or `warning` (exit 0) under `--allow-eval-failure`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SKILL_TEST_EVAL_FAILED` | error | The eval ran and did not pass: an output expectation the grader marked failed, or a tool verdict (`mustRun`, `mustNotRun`, `mustSucceed`, `sequence`) that did not hold. Which one is in `grading.json` / `tool-eval.json` under `data.artifacts.outputDir`'s `results/` | Read the eval's entry in `grading.json` and `tool-eval.json`, then fix the skill — or the expectation, if it asks for the wrong thing |

### `vat doctor` findings (never overridable)

Emitted only by `vat doctor`, one per check whose outcome is not a pass, and declared as
`NonOverridableCode` in `packages/schema/src/validation-codes.ts` — doctor diagnoses a config that
may not exist and reads no `validation.severity`, so a `validation.severity` or `validation.allow`
key for either would parse and do nothing, and both refuse it. No `location`: a check is about the
environment, not a file. The message is `<check name>: <what it found>`; `fix` is the check's
suggestion when it has one. The row itself is in `data.checks`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `DOCTOR_CHECK_FAILED` | error | A check ran and the thing is wrong (`outcome: fail`): an unsupported Node.js, no git, no repository, no or an invalid config, a stale source-tree build, a command module that does not load | Follow the finding's `fix` (the check's suggestion), then re-run `vat doctor` |
| `DOCTOR_CHECK_WARNED` | warning | A check could not reach an answer (`outcome: undetermined`) — the npm registry did not answer, a file could not be read. Nothing was verified, which is not the same as healthy, but it does not fail the run | Restore what the message names (network, permissions) and re-run; the check reports `pass` or `fail` once it can answer |

### `vat rag index` findings (never overridable)

Emitted only by `vat rag index`, about a document the index does not hold in full or about the
provider's configuration, and declared as
`NonOverridableCode` in `packages/schema/src/validation-codes.ts` — the verb reads no
`validation.severity`, so a `validation.severity` or `validation.allow` key for it would parse and
do nothing, and both refuse it. `location` is the document's path relative to the crawl root; the
message carries the reason. The counters in `data` still report everything that did land.

| Code | Severity | What | Fix |
|---|---|---|---|
| `RAG_DOCUMENT_INDEX_FAILED` | error | A document the crawl admitted is not in the index: the provider could not chunk or embed it. A file the crawl could not read or refused to parse is `RESOURCE_UNREADABLE` / `RESOURCE_PARSE_LIMIT_EXCEEDED` / `RESOURCE_PARSE_WORKER_DIED` instead, as in every crawling verb. Its content is not searchable. A chunk table that cannot be read — files the OS refuses, a table another tool or build wrote or whose metadata fields have changed type, or damaged files — is not this finding: the run is refused `INPUT_UNREADABLE`, the message naming which | Fix what the message names — the file's permissions, or the content the chunker or embedder rejected — then re-run `vat rag index`; unchanged documents are skipped |
| `RAG_CHUNKING_CONFIG_ADJUSTED` | warning | The RAG provider adjusted its chunk budget to fit the embedding model — a `targetChunkSize` over the model's token limit was clamped — or doubts it: a padding factor that can still produce chunks the model truncates. Text past the limit is not embedded, so it is not searchable | Lower `targetChunkSize` or `paddingFactor` in the RAG provider's configuration |
| `RAG_METADATA_NOT_STORED` | warning | A document is indexed without one of its metadata fields: the metadata schema does not accept the value (another type, an unknown enum member, a wrong list item or object property, a date that is not an ISO 8601 date of a real day), or the schema requires a field the document does not have. The message names the field, the expected type, what was found and the schema's reason. The text is searchable; a filter on that field does not select the document. Reported on every run, for unchanged documents too | Correct the value in the document's frontmatter, or the metadata schema, then re-run `vat rag index` |
| `RAG_DOCUMENT_WITHHELD` | warning | A document is not in the index because it is on the credentials list ([`DATA_CREDENTIAL_FILE_NOT_ROUTED`](#data_credential_file_not_routed)). It is counted in `resourcesWithheld`, and its rows from an earlier index are removed; LanceDB keeps the old versions of its files on disk until `vat rag clear` | Rename the document, or move it when its folder is what lists it, to have it indexed. To remove what an earlier index holds of it, run `vat rag clear`, then `vat rag index` |

### `vat resources check` and `query` data findings (never overridable)

Emitted by `vat resources check` and `vat resources query` (and so by `vat validate`'s checks
phase) when a statement names a `data__*`, `workspace_*` or `tsconfig_*` relation, one per reported routed pair that is not `facts`, and
declared as `NonOverridableCode` in `packages/schema/src/validation-codes.ts`. Always `error`. Not a
`validation.severity` key: the way to stop a file failing the run is to fix it or route it away with
`resources.extractors.data.exclude`, both visible in the tree. `location` is the routed path; the
message names the pair's state and code ([pair codes](#data-instance-codes)) and what happened;
`fix` is the pair's own remedy. In `check` it rides with the not-admitted findings, ahead of every
check's own, once per run however many checks name a `data__*` relation; in `query` the rows are
still published.

Which runs report it, and for which files: a run whose statements name a `data__*` relation reports
every routed file with no rows. A run whose statements name only `workspace_*` or `tsconfig_*`
relations reports only the files those steps read (for the workspace step each `package.json` and
`pnpm-workspace.yaml`; for the tsconfig step the data files it declares to read): `vat resources query "SELECT * FROM workspace_packages"` or
`... FROM tsconfig_files` does not exit 1 on an unrelated malformed `config/x.json`, although the stage
still extracts every routed file. In `check`, a full run reports a broken data file when any declared
check reads the instance, and `vat resources check --check foo` only when `foo` does.

`TS_FILE_NO_ROWS` is the same finding for the `ts` instance: a run whose statements name a `ts__*`
relation or `ts_imports` reports every file that instance routed with no rows, under the same rules
(one per pair, fails the run, rides with the not-admitted findings in `check`), its route-away
being `resources.extractors.ts.exclude` and its pair codes [the TypeScript instance's](#typescript-instance-codes).

`MAP_FILE_NO_ROWS` is the same finding for the maps a run's statements reach: one for each file and
code, naming every map it stopped, however many checks name them. The ways past it are the map's
`exclude` and `resources.unmapped`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `DATA_FILE_NO_ROWS` | error | A file the `data` instance routed has no rows this run: `defective` (the bytes or the file decide it, the same every run) or `refused` (this run decided it). Every `data__*` relation answers without it; `data__routes` names it with its state and code. One code for every pair code, because the pair codes are `data__routes.code` values the file's state is read from, not findings, and a separate code each would be eight codes that say one thing to the run | `defective`: fix the file, or route it away with `resources.extractors.data.exclude` (a workspace member routed away keeps its `workspace_packages` row with null fields and a `WORKSPACE_MEMBER_EXCLUDED` condition). `refused`: run again; one refused on every run is running out of time, so route it away, and one stopped by a heap or stack cap reaches it again on this machine, so make the file smaller or simpler, or route it away. The one exception is a pair refused because the run holds as many bytes of rows as it may with the projection store off (`PARSE_LIMIT_EXCEEDED`, its detail says "no store to write them to"): a rerun refuses it again, so the fix is to run with the projection store on, inside a git repository, and routing it away is the alternative. A root input the workspace step reads (the root `package.json`, `pnpm-workspace.yaml`) is never told to route itself away, which would refuse its root `DATA_REQUEST_UNROUTED`; its fix is the one its root's `WORKSPACE_ROOT_NO_ROWS` gives: fix the file; make it smaller or simpler (a cap its bytes reach, or a heap or stack cap); run with the projection store on, inside a git repository (a pair refused for the bytes of rows a store-off run holds, which a rerun refuses again); run again (a time cap, a parse worker that died; after stopping whatever writes it, for a file that changed or vanished); or the filesystem fault's own fix |
| `TS_FILE_NO_ROWS` | error | A file the `ts` instance routed has no rows this run, as `DATA_FILE_NO_ROWS` is for the `data` instance: `defective` (the bytes or the file decide it, the same every run: `TS_PARSE_ERROR`, `BLOB_NOT_TEXT`, a cap the bytes decide, a read the filesystem refused) or `refused` (this run decided it). Every `ts__*` relation and `ts_imports` answers without it; `ts__routes` names it with its state and code ([pair codes](#typescript-instance-codes)). Reported once per run of a verb whose statements name a `ts__*` relation or `ts_imports`; a run naming neither never stages the instance. A run naming both instances reports each instance's files under its own code | `defective`: fix the file, or route it away with `resources.extractors.ts.exclude`. `refused`: run again, after stopping whatever writes the file if it changed or vanished; one refused on every run is running out of time, so route it away, and one stopped by a heap or stack cap reaches it again on this machine, so make the file smaller or simpler, or route it away. A pair refused because the run holds as many bytes of rows as it may with the projection store off (`PARSE_LIMIT_EXCEEDED`, its detail says "no store to write them to") is refused again on a rerun: run with the projection store on, inside a git repository, or route it away |
| `MAP_FILE_NO_ROWS` | error | A file has no rows this run in the maps the message names: `defective` or `refused`, with a [code](#map-codes-of-one-file). Every other file still answers, and each map's `<map>__routes` names this one. The message quotes what the module's own error said, except for a credential file | `defective`: fix the map or the file, or keep the file from the map with the map's `exclude`, or from every map with `resources.unmapped`. `refused`: run again; if it is refused on every run, have the map do less, or keep the file from it. A parsed file is read in the job that maps it, so for one keep the file out first, or split it |

### `vat corpus scan` findings (never overridable)

Emitted only by `vat corpus scan`, one per seed entry the scan could not finish, and declared as
`NonOverridableCode` in `packages/schema/src/validation-codes.ts` — the verb reads no project
config, so a `validation.severity` or `validation.allow` key for it would parse and do nothing, and
both refuse it. No `location`: the entry is named by `field` (`plugins[<index>]` in the seed) and in
the message. The row itself is in `data.entries`. A `warning`, so the scan still exits 0: every
other entry's outcome is trustworthy, and the one that could not be done is named rather than
dropped. Only a **coded** refusal becomes this row: an uncoded throw inside an entry's audit is a
defect in VAT, not a property of the plugin, so it ends the whole scan as `INTERNAL_ERROR` (exit
2) instead of being swallowed into a warning over a broken build — and a write under `--out` the OS
refuses ends it as `RUN_INCOMPLETE`.

| Code | Severity | What | Fix |
|---|---|---|---|
| `CORPUS_ENTRY_INCOMPLETE` | warning | A seed entry whose audit could not run (`audit: unloadable` — a source path that is not there, a clone that failed, a `validation:` block a project config would refuse), or whose review, asked for with `--with-review`, did not finish (`review: error`) | Fix what the message names — the entry's `source`, network access for a clone, or the failing skill review in `<name>-review.md` — and re-run the scan |

### `vat claude plugin uninstall` findings (never overridable)

Emitted only by `vat claude plugin uninstall`, always at `warning`, and declared as
`NonOverridableCode` in `packages/schema/src/validation-codes.ts` — the verb acts on Claude user
state and reads no project config, so a `validation.severity` or `validation.allow` key for it
would parse and do nothing, and both refuse it. `location` is the plugin key.

| Code | Severity | What | Fix |
|---|---|---|---|
| `PLUGIN_UNINSTALL_INCOMPLETE` | warning | The plugin's directory was under the Claude marketplaces tree with no entry in `installed_plugins.json` — a half-removed install, or one VAT never made. The directory, cache and settings entry were removed (under `--dry-run`, would be removed), and `data.plugins[]` still reports `removed: true`; but VAT reverses only the artifacts its own install writes, so an install it did not record may have written others it cannot see. Also raised when the plugin's directory (or cache) IS another registered plugin's on disk — `Old@mp` beside `old@mp` on a case-insensitive filesystem, a linked marketplace, or another plugin's directory that is a link to it (judged by device and inode, or by the case-folded real path where the filesystem reports no inode): that directory is kept and only the registry and settings entries go, and the message names the plugin it belongs to. Likewise when another registered plugin's directory could not be examined (the OS refused it), so that it cannot be ruled out as the same directory: kept, never removed on uncertainty, the message naming that directory and the errno — and the uninstall is not blocked | Check Claude Code for leftovers of the plugin (`/plugin`) and remove them there |
| `PLUGIN_NOT_INSTALLED_BY_VAT` | warning | The plugin is there, but nothing shows VAT installed it: its marketplace directory holds no `.vat-marketplace` marker (a marketplace Claude Code added; one a VAT older than the marker installed, when named by key), the marker names another package (`--all`), or the marketplace directory is gone. Nothing of the plugin was changed — no directory, no `installed_plugins.json` record, no settings entry — and `data.plugins[]` reports `removed: false`. | Remove the plugin in Claude Code (`/plugin`), or re-run with `--force` to have VAT remove it |
| `PLUGIN_KEPT_SIBLING_UNEXAMINED` | warning | A plugin directory was kept, not removed, because the OS refused to examine another plugin's directory it may be the same entry as (a link, or a case alias): VAT never deletes what may BE a kept sibling. The registry entry is removed. The finding's `link` is the kept directory's absolute path (it has no `location`); also emitted when `vat claude plugin install` uninstalls what `vat.replaces` names. | Make the directory the message names readable, then remove the kept directory if nothing uses it. |

### Leftover findings (never overridable)

Emitted beside any verb's refusal, always at `warning`, and declared as `NonOverridableCode` in
`packages/schema/src/validation-codes.ts` — it reports what a failure path could not clean up, not a
check a config could tune. `link` is the entry left behind (an absolute path; it has no `location`). The run's refusal is the failure's
own: what was left is recorded beside the failure, never as its cause, so it never decides the code.

| Code | Severity | What | Fix |
|---|---|---|---|
| `TREE_CLEANUP_INCOMPLETE` | warning | The OS would not let VAT remove something it had made. Either the run failed and, undoing its work, could not remove a temporary directory or a staged copy (a dot-named `*.vat-staged-*` entry beside a destination) — nothing at the destination itself changed; or the run succeeded and the previous tree it replaced, parked as `*.vat-staged-*.previous` beside the new one, would not go (`vat claude plugin install` and `vat skills install`: a plugin's cache, a marketplace copy or a skill; `vat skills build`: the previous `dist/skills`, or one bundle under `--skill`; `vat skills package`: the previous package at the output; `vat claude plugin build`: the previous marketplace), or its `$TMPDIR` staging directory would not go once the install was complete; or a remove (`vat rag clear`, `vat cache clear`) moved what it removes off its path and the OS would not then delete it — beside that run's `RUN_INCOMPLETE`, which still carries the work it finished. Either way the entry named is VAT's leftover, and `vat inventory --user` does not read a `*.vat-staged-*` entry as a version or a marketplace. | Remove what the message names yourself, making it writable first if the OS refused; nothing VAT made uses it. |

### Claude Settings Codes

Emitted only by `vat audit settings` — about a Claude settings file (`--file`), the settings paths
Claude Code reads (`--show-paths`), or the settings the layers merge into (the default mode) — and
declared as `NonOverridableCode` in `packages/schema/src/validation-codes.ts`: the verb reads
Claude settings, never a project's `validation:` block, so a `validation.severity` or
`validation.allow` key for any of them would parse and do nothing, and both refuse it. Each
finding's `location` is the settings file, relative to the report's `data.root` (the directory the
command ran in); `field` is the dotted key path inside it when there is one, and is absent for a
finding about the document as a whole.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SETTINGS_FILE_INVALID` | error | The file given to `--file` was read, and its content does not parse as JSON, or a field violates the settings schema for its type (managed, user or project) — one finding per schema violation. Claude Code ignores a settings file it cannot parse and does not apply a field of the wrong shape, so the policy the file carries is silently not in effect. A file that is absent or that the OS refuses is not this finding: nothing was read, so the run is refused instead (`USAGE_INVALID` / `INPUT_UNREADABLE`, exit 2) | Fix the field the finding names, or the JSON syntax, then re-run `vat audit settings --file` |
| `SETTINGS_TYPE_AMBIGUOUS` | info | The file could be a user or a project settings file. The two share one schema, so nothing in the file tells them apart; it was validated as a user file. The verdict does not depend on the answer, but the reported `detectedType` does, and `typeConfidence: ambiguous` says so rather than presenting a guess as a detection | Pass `--type user` or `--type project` to state which it is |
| `SETTINGS_PATH_DEPRECATED` | error | A managed settings file exists at a path Claude Code no longer reads (the legacy Windows managed-settings location): the organisation's managed policy in that file is not in effect, while the file's presence suggests it is | Move the managed settings file to the current managed-settings path (`vat audit settings --show-paths` lists it) and remove the legacy file |
| `SETTINGS_RULE_SHADOWED` | warning | A permission rule can never take effect: a `deny` rule shadows an `ask` or `allow` rule for the same tool, an `ask` rule shadows an `allow` rule, or a duplicate in the same list already decides it. The shadowed rule reads as policy and is not | Remove the shadowed rule, or narrow the rule that shadows it |
| `SETTINGS_MARKETPLACE_TOKEN_MISSING` | warning | A marketplace registered in the effective settings is sourced from GitHub and `GITHUB_TOKEN` is not set in the environment the audit ran in, so a private repository cannot be fetched and its plugins would not install or update | Set `GITHUB_TOKEN` in the environment Claude Code runs in, or register the marketplace from a public source |

### Compatibility and Settings Lane Codes

Emitted only by `vat audit --compat` (with or without `--settings`), on the plugin the lane was
asked about, and declared as `NonOverridableCode` in `packages/schema/src/validation-codes.ts`: they
answer an operator who asked with a flag, not a rule of the project's `validation:` block, and
`validation.severity` and `validation.allow` both refuse a key for either. They say as
findings what the row's `compatibility:` and `settings:` blocks say, so the report's `status`, the
row's `status` and `data.counts` agree with the blocks and with stderr. Both are warnings: they
move the status to `findings` and never the exit code.

| Code | Severity | What | Fix |
|---|---|---|---|
| `SETTINGS_POLICY_CONFLICT` | warning | The settings given to `--settings` block something the plugin declares — a tool, a hook, an MCP server or a model. One finding per conflict; `location` is the plugin, and the message names what is blocked, the rule, and the settings file and level it comes from | Remove what the policy blocks from the plugin, or change the settings rule the message names |
| `COMPAT_NOT_CHECKED` | warning | A lane could not look at something, so its answer for the plugin does not cover it: the compatibility analysis could not run for the plugin at all (`location` is the plugin), or one path beneath it could not be read or parsed, or is on the [credentials list](#data_credential_file_not_routed) and so was not read (`location` is that path). It is filed beside what another check says of the same file (`SCAN_PATH_UNREADABLE`, `PLUGIN_INVALID_JSON`, `SKILL_MISSING_FRONTMATTER`), and a plugin neither lane could run for is one finding, not two | Make the path readable and well-formed, then re-run. For a file on the credentials list, rename it, or move it when its folder is what lists it |

### Structural reports (info, always emitted)

Declared as `InfoCode` beside the list above. Display-only inventory rows; never fail a run.

| Code | What |
|---|---|
| `SKILL_IMPLICIT_REFERENCE` | A file is referenced by a bare path in prose rather than a markdown link; tooling cannot follow it — consider a `[text](path)` link |
| `SKILL_UNREFERENCED_FILE` | A markdown file in the skill directory is reachable from no link in the SKILL.md link graph (`--warn-unreferenced-files`) — link it or remove it |

### Verify-time consistency codes

Emitted by `vat verify`'s consistency check (`packages/cli/src/commands/consistency-check.ts`),
which treats config.yaml discovery as the source of truth and `package.json` as the suspect.
Declared as `ConsistencyCode` in `packages/schema/src/validation-codes.ts`. Severity is fixed per
code. `publish` is read off the merged config (`skills.defaults.publish`, overridden by
`skills.config.<name>.publish`; default `true`). `publish: false` names an in-place skill: validated
at source, never built into `dist/skills/`, never expected by `vat verify`, and out of the pool-side
rows (the first six). A plugin-local skill — a git-tracked skill directory under a plugin's
`skills/` — is assigned to its plugin by location whatever `publish` says, and never gets
`SKILL_UNPUBLISHED`; one git does not track ships nowhere and is treated like any other skill.

| Code | Severity | What | Fix |
|---|---|---|---|
| `CONFIG_REFERENCES_UNKNOWN_SKILL` | error | `skills.config.<name>` names a skill no discovered SKILL.md declares | Fix the typo in `vibe-agent-toolkit.config.yaml`; the key must equal a discovered frontmatter `name` |
| `PUBLISHED_SKILL_NOT_IN_PACKAGE_JSON` | error | A published skill (`publish` defaults to `true`) is absent from `package.json` `vat.skills` | Add the name to `vat.skills`, or set `skills.config.<name>.publish: false` |
| `PACKAGE_JSON_LISTS_UNKNOWN_SKILL` | error | `vat.skills` names a skill the config globs did not discover | Remove it from `vat.skills`, or make `skills.include` match its SKILL.md |
| `UNPUBLISHED_SKILL_IN_PACKAGE_JSON` | warning | A `publish: false` skill is still listed in `vat.skills` — contradictory | Remove it from `vat.skills`, or drop the `publish: false` |
| `PUBLISHED_SKILL_NOT_IN_PLUGIN` | error | A published skill is assigned to no plugin under `claude.marketplaces` | Add it to a plugin's `skills:` selector, `git add` it if it sits under a plugin's `skills/` untracked, move it to its own directory if it is nested inside another skill's, or set `publish: false` |
| `PLUGIN_REFERENCES_UNKNOWN_SKILL` | error | A plugin's `skills:` selector matches no discovered skill — or matches only `publish: false` skills this plugin does not ship itself (in-place ones, or ones plugin-local to another plugin), which `dist/skills/` never carries | Fix the selector in `claude.marketplaces.<mp>.plugins`, or set `skills.config.<name>.publish: true` for a skill the plugin ships |
| `SKILL_UNPUBLISHED` | info | A pool skill is `publish: false` — in-place: validated at source, never bundled into `dist/skills/`, never expected by `vat verify` | To distribute it through the pool, set `publish: true` (or drop the `false` under `skills.defaults`) |
| `VENDORED_LICENSING_MISSING` | error | A vendored Apache-2.0 copy lacks its committed licensing files (`skill-creator` in `agent-skills`: `vendor/skill-creator/LICENSE.txt` / `ATTRIBUTION.md`; TypeScript in `resources`: `src/vendor/ATTRIBUTION.md`), or the package's `files` does not ship them (`vendor/`; `dist` for TypeScript) (VAT's own repository only) | Restore the licensing files and the `files` entry |

### OKF conformance codes

Emitted by `vat okf validate` (`packages/resources/src/okf/`), declared as `OKF_FINDING_CODES` in
`packages/resources/src/okf/types.ts`, each naming the OKF specification clause it enforces.
**Severity is a per-bundle dial, not a per-code one**: `okf.bundles.<name>.severity` (`error` |
`warning` | `info`, default `error`) stamps every finding of that bundle; the three `*_UNREADABLE`
codes say conformance was *not assessed* rather than that a document is non-conformant.

| Code | Spec | What | Fix |
|---|---|---|---|
| `OKF_FRONTMATTER_MISSING` | §11.1 | A non-reserved `.md` has no YAML frontmatter block (`index.md` and `log.md` are exempt) | Add a frontmatter block with at least `type` |
| `OKF_FRONTMATTER_UNPARSEABLE` | §11.1 | The frontmatter YAML does not parse | Fix the YAML |
| `OKF_FRONTMATTER_NOT_A_MAPPING` | §4.1 | The frontmatter parses to a sequence or scalar, so no keys can be read | Remove the leading dashes, or indent the list under a key |
| `OKF_TYPE_MISSING` | §4.1 | The frontmatter carries no `type`, the one always-required key | Add a descriptive `type` |
| `OKF_TYPE_INVALID` | §11.2 | `type` is not a non-empty string (an unquoted scalar decoded to a number or boolean) | Quote the value |
| `OKF_INDEX_FRONTMATTER_NOT_PERMITTED` | §8 | `index.md` carries frontmatter beyond the one permitted key | Remove the frontmatter from the index |
| `OKF_VERSION_MALFORMED` | §12 | `okf_version` is not a quoted `<major>.<minor>` string | Write `okf_version: "0.2"` |
| `OKF_VERSION_MISMATCH` | §12 | The bundle declares an `okf_version` other than the one this run checks | Update the declaration, or target the revision VAT checks |
| `OKF_LINK_ESCAPES_BUNDLE` | §2 | A cross-link resolves outside the bundle root, so it does not travel with the bundle | Move the target inside the root, or link an absolute URL |
| `OKF_ROOT_RELATIVE_LINK_UNRESOLVED` | §6.1 | A `/`-anchored link resolves against the bundle root and points at nothing | Re-anchor it relative to the document, or move the target into the bundle |
| `OKF_BROKEN_CROSS_LINK` | §6.1 | A cross-link target does not exist in the bundle | Create the target or fix the link — the publisher is the one party who can |
| `OKF_LINK_CASE_MISMATCH` | — | The target exists under a different case; opens on the publisher's machine, 404s on a case-sensitive filesystem | Re-spell the link to the on-disk path, or rename the file |
| `OKF_LINK_NORMALIZATION_MISMATCH` | — | The target resolves only after Unicode normalization; same visible name, different bytes | Normalize both link and filename to NFC |
| `OKF_DOCUMENT_ESCAPES_BUNDLE` | §2 | A `.md` entry is a symlink out of the bundle and is excluded from the conformance population | Copy the file into the root, or remove the link |
| `OKF_BUNDLE_ROOT_UNREADABLE` | — | `okf.bundles.<name>.root` is not a readable directory, so the bundle was not checked at all (a `validateOkfBundle` finding; `vat okf validate` ends on it as an `INPUT_UNREADABLE` refusal, exit 2) | Point the root at the directory holding the concept documents |
| `OKF_SUBDIRECTORY_UNREADABLE` | — | A directory beneath the root could not be listed, so nothing beneath it was checked (also: a cross-link whose target directory refused a listing was not judged) | Fix its permissions, or move it outside the bundle root |
| `OKF_DOCUMENT_UNREADABLE` | — | A document inside the bundle could not be read, so its conformance was not assessed | Fix its permissions, or remove it from the bundle root |

### Projection blob conditions

Rows of the resource projection's `blob_conditions` table
(`packages/resources/src/projection/blob-facts.ts`), queryable with `vat resources query` and
`vat resources check`. This is an **open vocabulary** by design (`architecture/resource-projection.md`
§2) — a new diagnostic adds a row kind, never a column — but every kind emitted today is listed here.
Severity is fixed per row; nothing overrides it.

| Code | Severity | What |
|---|---|---|
| `HTML_PARSE_ERROR` | warning | An HTML blob produced a parse5 error; `message` is the parse5 error code (e.g. `missing-end-tag`) and `line` the position |
| `UNRESOLVED_REFERENCE` | warning | A markdown reference-style link (`[text][label]`) has no matching definition, so it is not a link at all; `message` is the label as authored |

### Data instance codes

The `data` instance turns routed JSON, JSONC, JSON Lines and YAML files and every `.npmrc` into the `data__*` relations
(`packages/cli/docs/resources.md`, `vat resources query`). Two kinds of code, neither a
`validation.severity` key, and one finding a pair with no rows is reported under
(`DATA_FILE_NO_ROWS`, below).

**Conditions** are facts: rows of `data__conditions` beside the file's nodes, stored with them.
The file still answers; nothing refuses.

| Code | Severity | What |
|---|---|---|
| `DATA_DUPLICATE_KEY` | warning | A key repeats in one object (a YAML mapping, its keys compared by `key`, so a non-string key by its source text). The last occurrence wins: every earlier occurrence and its descendants are `shadowed` in `data__nodes` and absent from `data__values`. One row per occurrence after the first, at the repeating (later) member's `node`, `line` and `column` |
| `DATA_LOSSY_NUMBER` | warning | A number lexeme whose exact decimal value differs from the double it reads as (the shortest round-trip form of that double), or whose double is not finite: `9007199254740993` and `1e400` are lossy, `0.1` is not. In YAML, `.inf`, `-.inf` and `.nan` are lossy, and a hex (`0x`) or octal (`0o`) integer is lossy exactly when its double differs from it. `value` holds the double; `lexeme` keeps the source text |
| `DATA_NON_STRING_KEY` | warning | A YAML mapping key that is not a string: a number, boolean or null (`1:`, `true:`, `~:`) or a collection. The member is keyed by the key's trimmed source text, which `key` holds and the `pointer` segment escapes like any key; quote the key (`"1":`) to make it a string. One row per such key, at its member's `node`, `line` and `column` |
| `DATA_YAML_DUPLICATE_KEY` | warning | A YAML mapping key equal to an earlier key of the mapping as YAML compares keys, which YAML forbids. YAML's node equality (YAML 1.2.2, 3.2.1.3): a scalar by its tag (explicit, else the one the core schema resolves) and canonical value (an integer exactly; a float as the real number its digits write, so `0.0` and `-0.0` are one, the core schema's canonical float being `0`, while `1e400` and `2e400` are two), a collection by its tag and content (a sequence's items in order, a mapping's members as a set), an alias as the node it names. So `~`, `null` and an empty key are one key, `1` and `0x1` one, `"1"` and `!!str 1` one, `[a]` and `[ a ]` one, `{a: 1, b: 2}` and `{b: 2, a: 1}` one, while `1` and `1.0`, `"1"` and `1`, `!foo x` and `x`, and `[a, b]` and `[b, a]` are two. A scalar under the non-specific tag `!` is a string, so `! x` and `x` are one. A collection holding an alias to an enclosing one is compared as the infinite tree it unfolds to, so two cycles that unfold alike are one key however they are written. The keys of a mapping inside a collection key are held unique too. Decided on the parsed document, beside `DATA_DUPLICATE_KEY`'s text comparison, which still decides shadowing. The message names no key. One row per such key, at its member's `node`, `line` and `column` (its key, after any tag or anchor); a repeat inside a collection key is one row about the member whose key holds it, at the repeated key. A document whose cyclic collection keys take more comparison steps than VAT's bound is `DATA_PARSE_ERROR`, never its keys called distinct |

**Pair codes** say why a routed file has no rows: the `code` column of `data__routes`, and of
`ts__routes` for the [TypeScript instance](#typescript-instance-codes). Its `state` is one of these
in every instance (the schema's own description of the column, shared by both routes relations,
which a unit test holds this list to):

- `facts`: the pair's rows are held
- `defective`: the bytes or the file decide it (a parse error or another defect its instance's pair codes name, not text, a cap the bytes decide, a read the filesystem refused or failed), so the same file fails the same way every run: fix the file or exclude it in its instance's block (resources.extractors.data or resources.extractors.ts)
- `refused`: this run decided it (a time, heap or stack cap, a worker death, bytes changed or gone under the run, the machine out of descriptors or the path busy), so a rerun may answer, except a pair refused because a store-off run holds as many bytes of rows as it may: a rerun refuses it again, so run with the projection store on, inside a git repository

Neither failing state is stored. Every `data__*` relation answers from the `facts` pairs, so a
statement over the other files is never blinded by a broken one. Each pair that is not `facts` is
instead one [`DATA_FILE_NO_ROWS`](#vat-resources-check-and-query-data-findings-never-overridable)
error at its path, naming its state, code and detail, once per run of a verb whose statements name
any `data__*` relation, or, for the files a step reads, any `workspace_*` or `tsconfig_*` relation; it
fails the run (exit 1). A `refused` pair fails it too: the run could not
read the file, so its green would not cover it, and the remedy is to run again (a pair refused for the bytes a store-off run holds is the exception: run with the projection store on, as `DATA_FILE_NO_ROWS` says). `data__routes`
carries every pair's state and code for a check that asserts its own inputs.

| Code | State | What |
|---|---|---|
| `DATA_PARSE_ERROR` | defective | The text is not valid under the path's variant: malformed JSON or YAML, a JSON Lines record (a line of a `.jsonl` or `.ndjson` file, ended by LF only, holding anything but spaces and tabs; a CR is JSON whitespace) that is not exactly one strict JSON value, or a comment or trailing comma in a file routed as strict `json` (route it as `jsonc` if the tool reading it allows them). The message names the first error, its line and column; for YAML, the earliest error the YAML parser reports, by its code. A YAML alias that names no anchor before it is this code too, and the message gives its place and not its name, which may be a secret. In JSON, a closer that does not match the innermost open bracket or brace, or closes one when none is open, is named before the file is parsed: the message names that closer even when an earlier error exists. In JSON Lines this holds per record: each record is scanned before it is parsed, so the closer is named over an earlier error in its own record, never over an earlier record's error, which is reported first |
| `DATA_LONE_SURROGATE` | defective | A key or string holds a lone UTF-16 surrogate: an escape in `\uD800` to `\uDFFF` with no partner. RFC 8259 admits it (and a YAML double-quoted `\u` escape can write one), but no UTF-8 text can hold it, so two keys that differ only by one would be stored as the same key. The message says whether a key or a string holds it, and its line and column. Fix the file (escape the whole code point, or remove the escape), or route it away with `exclude` in `resources.extractors.data` |
| `DATA_YAML_VERSION` | defective | A YAML stream's `%YAML` directive names a version other than 1.2, the only version VAT reads (a 1.1 reader resolves `yes`, `on` and `0777` differently, so its rows would not be the file's). The message gives its line and column. Remove the directive or make it `%YAML 1.2` once the file reads the same under 1.2, or route it away with `exclude` in `resources.extractors.data` |
| `BLOB_NOT_TEXT` | defective | The bytes are not text, by the one predicate the blob lane uses (a NUL in the first 8000 decoded code units; a UTF-16 file with its BOM is text); the same code the blob lane records for a binary file |
| `PARSE_LIMIT_EXCEEDED` (input, output rows, output bytes, depth) | defective | The file breaches a cap its bytes decide: its size, its node count, the size of its rows, or its nesting depth. For JSON, depth is measured by a token scan before the parse, and a closer that does not match is `DATA_PARSE_ERROR` before the parse too, so neither a deeply nested file nor a malformed one recurses past the cap. For YAML, each document's nesting is measured before it is composed, a stream stops being read once its documents alone pass `outputRows`, and rows, depth and a floor of the rows' bytes are counted as the alias-expanding walk produces them; the walk stops at the first cap they pass, so an alias bomb (many rows, or one long string aliased many times) is refused before its expansion is written out; an expanded alias's rows count against `outputRows` and `outputBytes` like any other |
| `PARSE_LIMIT_EXCEEDED` (time, heap, stack, rows held) | refused | The parse ran out of time, heap or stack in this run; or, with no projection store (turned off, or a tree git cannot key, for example one outside a repository: [the full list](architecture/fact-extractors.md#amendment-2026-11-19-content-identity-per-source)), the run already held as many extracted rows as it holds in memory (64 MiB of their JSON, one data file's byte cap), and the message says so: run with the store on, in a tree git can key, where row sets are written as they are extracted. A store that is on but full, locked or damaged never refuses a file: the run writes its row sets to a temporary file of its own. YAML nested past `outputDepth` is the depth case above, before it is composed; YAML within it that still overflows the composer's stack (under a `stackMb` smaller than the default) is this stack case |
| `PARSE_WORKER_DIED` | refused | The parse worker died holding the file |
| `BLOB_CONTENT_CHANGED` | refused | The file's bytes changed between the run keying it and the data stage reading it |
| `BLOB_UNREADABLE` | defective or refused | The file could not be read. The fault table under "Filesystem faults: which refusal" decides, for a source found as content: `defective` (with a remedy written for a routed file: fix the permission, the device or the file type, or `exclude` it) for a refused permission, a failed device or any other class the table answers `INPUT_UNREADABLE`; `refused` for the classes it answers `RUN_INCOMPLETE`, such as descriptors exhausted or a busy path. A file gone since the run listed it is `refused` |

A declared `resources.extractors.data` block that routes no file in the bound extent refuses the
run `CONFIG_INVALID` when a statement names a `data__*` relation. An `include` glob that matches no
`.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file in the bound extent, while the block routes other files, is not a refusal:
it is the [`DATA_INCLUDE_GLOB_INERT`](#data_include_glob_inert) finding. `allowEmpty: true` on the
block excuses both: one key, two meanings, so setting it for an empty block also silences a
mistyped `include` glob.

### Map codes of one file

A map is a module `resources.maps` names ([how to write and configure one](../packages/cli/docs/resources.md#maps-rows-of-your-own)).
These are the `code` values of its `<map>__routes`, not findings: a file with one is reported as
[`MAP_FILE_NO_ROWS`](#vat-resources-check-and-query-data-findings-never-overridable). A file is mapped whole or not at all.

| Code | State | What |
|---|---|---|
| `MAP_FAILED` | defective | The map threw, or returned a row its tables do not allow. TypeScript throwing in a question about a name (`declarationsOf`, `globalStatus`) is this too, though the map caught it, unless it ran out of stack, which is `PARSE_LIMIT_EXCEEDED`. The message names the map, the file and, for a throw, the module's line |
| `PARSE_LIMIT_EXCEEDED` | defective or refused | `defective` past a cap the file's text decides: its size, the rows returned, their bytes, their depth, how deep a parsed file is nested (a YAML alias that holds itself has no end), or free text over half of the file and 256 bytes. `refused` when the map, or for a parsed file reading it or mapping it, ran out of time, heap or stack, TypeScript answering a question about a name and the parser of a fence included, or, as for the `data` instance, a run with no store to write to already held 64 MiB of rows (as JSON): those of `data__*` and `ts__*` first, then the maps' file by file, and in each file map by map, each content once however many files have it |
| `MAP_CREDENTIAL_FILE` | refused | The file is on the [list of credential files](#data_credential_file_not_routed), which for maps also holds `.yarnrc.yml`, `.yarnrc.yaml`, `.npmrc`, and the map is not given it: a column of the map keeps free text (`max`, not `oneOf`), or the file is a data file, a script or Markdown and the map does not take `raw`. Exclude the file, or have the map take `raw` and keep no free text |
| `DATA_PARSE_ERROR`, `DATA_LONE_SURROGATE`, `DATA_YAML_VERSION` | defective | As for a data file, for a map given the file parsed: every such map of the file fails. A fence of a Markdown file fails nothing: its `parse` gives null |
| `TS_PARSE_ERROR` | defective | As for [the `ts` instance](#typescript-instance-codes), for a map given the file parsed: syntax newer than VAT's TypeScript is this too, whatever version the project installs. A map that lists only `raw` still reads the file |
| `BLOB_NOT_TEXT` | defective | The file's name makes it a data file, a script or Markdown and its bytes are not text. A map that also takes `raw` gets it as `raw`, which its `variant` then says |
| `BLOB_UNREADABLE`, `BLOB_CONTENT_CHANGED`, `PARSE_WORKER_DIED` | as above | As for a data file |

**`CONFIG_INVALID` for a map** is one error, never one per file. A map whose module cannot be used, or
that no file reaches (its `include` matched nothing, or its module takes none of the kinds it was
given), breaks every check that reaches it (`RESOURCE_CHECK_BROKEN`, with the code in
`reason.refusal`), and `vat resources query` exits with it. Only `allowEmpty: true` on the map excuses
one no file reaches: a check's own `allowEmpty` does not. What config alone shows refuses the whole
run: an unknown key of a map, a bad name, a glob that starts with `!`, a `module` file that is not there. A key of
`resources` misspelt, `unmaped` for `unmapped`, is only warned of on stderr, and the maps then get the files it was to keep out.

### Codes of a reduce

A reduce is a module `resources.reduces` names ([how to configure one](../packages/cli/docs/resources.md#reduces-rows-from-rows)).
One with no rows to give breaks every check that reaches it, through another reduce or not (`RESOURCE_CHECK_BROKEN`, with
the code in `reason.refusal`), and `vat resources query` exits with it. Other checks run.

| Code | When |
|---|---|
| `CONFIG_INVALID` | It is wrong as written: its module cannot be used, `rows` and the module's `input.rows` name different lists, or a statement does not compile, calls a function whose answer is not fixed (`random()`, `date('now')`), reads where SQLite keeps a row (`rowid`, `_rowid_` or `oid`, where the relation declares no column of that name), or does not select exactly the columns its list declares, and `root` in a run of several roots. The rows do not matter: it is refused over none too |
| `INPUT_UNREADABLE` | It failed over the rows of this run. The message holds `REDUCE_FAILED`: a statement failed on a value (a date function given `'now'` out of a column, a `root` that is null or no root of the run), a text holds a NUL, a value is not of its column's type, a cap was passed, or the module threw or returned a row its tables do not allow |
| `RUN_INCOMPLETE` | It ran out of time, or its thread was lost. Run again |
| The code of what it reads | A map, a reduce or a relation below it has no rows to give. The message names each reduce on the way |

What config alone shows refuses the whole run (`CONFIG_INVALID`): an unknown key, a bad name, one a map has, reduces that read each other, a `module` file that is not there.

**Declared reads.** A relation computed by a resolve step reads only the files its own inputs name,
and only as the routing already reads them: no file is extracted on request.

| Code | What | Fix |
|---|---|---|
| `DATA_REQUEST_UNROUTED` | A file a resolve step needs is not routed to the `data` instance under the variant the step reads it as: no rule routes it, an `exclude` glob routes it away, the credentials rule refuses a file a glob does route (see `DATA_CREDENTIAL_FILE_NOT_ROUTED`), it is routed as another variant, or the run holds no file with content at the path. A step reading a file as `json` that the routing reads as `jsonc` is not refused: it reads the `jsonc` rows, which are identical for valid JSON. The step refuses with this code, naming the file that needed it, the path and the reason. The workspace step refuses only for a root input that decides membership (the root `package.json`, `pnpm-workspace.yaml`), and only that root; a member routed away is a `WORKSPACE_MEMBER_EXCLUDED` condition instead | Route the file in `resources.extractors.data` as the variant named; routing it is the only way that root's workspace rows come back. When the reason is the credentials rule, routing cannot help and a rerun refuses again: rename the file so its name matches no credentials pattern |

**Workspace relations.** The workspace resolve step (`workspace_packages`, `workspace_dependencies`,
`workspace_conditions`, `packages/resources/src/projection/workspace-packages.ts`) reads the root
`package.json` and `pnpm-workspace.yaml` and every member `package.json` through the declared
reads, and asks only whether lockfiles and `.yarnrc.yml` exist at the root, never their content.
`workspace_dependencies.targetPath` is the workspace member a dependency **names**, a structural
fact of the repository, never the package an installer would link: that outcome depends on registry
versions, the manager's version checks, `link-workspace-packages` from user-global config or the
environment, catalogs and `enableTransparentWorkspaces`, none of which a repository holds. A
`workspace:<path>`, `file:` or `link:` range, or a bare path (no protocol prefix, such as `../b`,
that the manager reads as a directory or tarball), names the member at that directory (`file:`,
`link:` and a bare path from the declaring package; a `workspace:` path from the declaring package
under pnpm and bun, from the project root under yarn berry; npm and yarn 1 have no `workspace:` path
form). A bare path's `protocol` is labelled as its manager reads it: under pnpm `link` for a
directory and `file` for a tarball, under every other manager (and an unknown one) `file`. Every
other range (`workspace:*`, `workspace:^1.2.0`, `catalog:`, a plain range, a git URL) names the
member whose `name` is the dependency's name; `npm:<name>@`, and pnpm's and bun's
`workspace:<name>@`, name `<name>`. npm names a member with no `name` by its folder (the derived
name is never written to `workspace_packages.name`); under every other manager such a member is
`WORKSPACE_MEMBER_NAMELESS` and no name reaches it. No version is checked, no catalog resolved, no
`.npmrc` read, and `range` is always as written. The root package is reachable by name under yarn
berry and pnpm (any range) and bun (`workspace:` only, and only when no member carries the name: the
member wins), never under npm or yarn 1. A check judges policy over `protocol` and `range`
in SQL: "a dependency that names a member must use `workspace:`" is
`protocol <> 'workspace' AND targetPath IS NOT NULL`. The one pnpm version rule read is what a
`pnpm-workspace.yaml` without `packages` means (every package before pnpm 10.5 when the file has no
other key, the root only from 10.5). Its **conditions** are rows of `workspace_conditions`; the
relations still answer:

| Code | What | Fix |
|---|---|---|
| `WORKSPACE_MEMBER_NO_ROWS` | A member's `package.json` has no rows this run (its `DATA_FILE_NO_ROWS` finding says why): the member keeps its `workspace_packages` row with `name`, `version` and `private` null, and has no dependency rows | Fix the member's `package.json` as its `DATA_FILE_NO_ROWS` finding says |
| `WORKSPACE_MEMBER_EXCLUDED` | A member's `package.json` is routed away from the data instance (`resources.extractors.data.exclude`): the same null row as `WORKSPACE_MEMBER_NO_ROWS`, and nothing refuses | None needed; route it back as `json` for its name and dependencies |
| `WORKSPACE_TARGET_UNKNOWN` | Some member's name is unknown (its `package.json` has no rows or is routed away), so every name match in the root is uncertain: a dependency with `targetPath` null may name one of those members, and a dependency matched to a member may too, since a name may be shared. A unique match is still picked. One per root, naming those members, at the root `package.json` (`.` when the run holds none) | Fix the member with no rows (its `WORKSPACE_MEMBER_NO_ROWS` or `WORKSPACE_MEMBER_EXCLUDED` row names it) |
| `WORKSPACE_DUPLICATE_NAME` | Two members a dependency's name can reach carry one name (npm's folder name for a member with no `name` counts; the root counts only where a name reaches it beside a member, so never under bun, npm or yarn 1). The condition sits on each of them and names the others; a dependency that names it by name names no one member, so its `targetPath` is null | Rename one |
| `WORKSPACE_PATH_UNRESOLVED` | A `workspace:`, `file:`, `link:` or bare path names no member's directory (a tarball, a directory outside the workspace, an absolute or home path, one leaving the analysis root), is a `workspace:` path under a manager with no path form (npm, yarn 1), or is bun's `link:<package name>`, which names a package registered with `bun link` rather than a directory. At the declaring member; `targetPath` is null | Point the path at a member's directory, or name the member with `workspace:` and its name |
| `WORKSPACE_MEMBER_NAMELESS` | A member with rows has no name (absent, empty or not a string) under a manager that names no member by its folder (every manager but npm), so no dependency can name it by name; a path still can. Under an unknown manager the message says npm would name it by its folder, and a dependency on that folder name is `WORKSPACE_MANAGER_UNKNOWN`. At the member | Give the member a `name` |
| `WORKSPACE_READ_AS_JSONC` | A `package.json` the step read is routed as `jsonc` (a `jsonc` rule of `resources.extractors.data`), so VAT read its `jsonc` rows; package managers parse `package.json` as strict JSON, so a comment or trailing comma VAT accepts would fail every manager. Once per manifest, at it | Route `package.json` as `json`, or keep the file strict JSON |
| `WORKSPACE_MANAGER_INFERRED` | The root `package.json` names no `packageManager` (or names yarn without a version), and VAT read the manager from which files exist at the root, never their content: `pnpm-workspace.yaml` means pnpm, otherwise exactly one manager's lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`); `.yarnrc.yml` means yarn berry and `yarn.lock` without it yarn 1. The message names the files. At the root `package.json` (`.` when the run holds none) | Set `packageManager` in the root `package.json` |
| `WORKSPACE_MANAGER_UNKNOWN` | No `packageManager` and no lockfile, or several managers' lockfiles, yarn of unknown flavour, or a manager VAT does not know, at the root `package.json` (`.` when the run holds none); or, at a member, a dependency whose target depends on that manager: the root package's name, a nameless member's folder name, a `workspace:` path, a bare path the managers read differently, or `link:<package name>`. Its `targetPath` is null. Membership is still read from `workspaces`, which npm, yarn and bun all read | Set `packageManager` in the root `package.json` |
| `WORKSPACE_MANAGER_VERSION_UNKNOWN` | `pnpm-workspace.yaml` has no `packages` key, whose meaning pnpm changed at 10.5.0, and the pnpm version is unknown (no `packageManager`, or one with no version); VAT reads the root only. At the root `package.json` (`.` when the run holds none) | Set `packageManager` with a version, or write `packages` |
| `WORKSPACE_NOT_DECLARED` | The manager reads no workspace at the root although one may be meant: yarn 1 and a root `package.json` listing at least one workspace package whose `private` is not truthy as JavaScript reads it (yarn 1 enables workspaces only in a private root; an empty list is a workspace with no member patterns), at the root `package.json`; or pnpm is the manager (named, or inferred from `pnpm-lock.yaml`), the run holds no `pnpm-workspace.yaml` at the root, and a `package.json` under it declares a `workspace:` dependency, at that `package.json`. The root has no workspace rows | yarn 1: set `"private": true` in the root `package.json`. pnpm: add `pnpm-workspace.yaml` at the root, run VAT from the workspace root above, or, for a fixture, route it away with `resources.extractors.data.exclude` |
| `WORKSPACE_ROOT_OUTSIDE_ROOT` | A `package.json` under an analysis root that declares no workspace declares a `workspace:` dependency, so its workspace root may lie above the analysis root (or the root's declaration is missing). At that `package.json`. A `package.json` under a nested workspace (a directory holding a `pnpm-workspace.yaml`, or a `package.json` with `workspaces`) is passed over. A member above whose manifests use only plain ranges leaves no such trace; `WORKSPACE_ROOT_MAY_BE_ABOVE` marks that case | Run VAT with the workspace root as its analysis root, or, for a fixture, route it away with `resources.extractors.data.exclude` |
| `WORKSPACE_PACKAGES_MALFORMED` | The member pattern list (`pnpm-workspace.yaml#packages`, `package.json#workspaces`) is not an array of strings, or a pnpm before 10.5 refuses a `pnpm-workspace.yaml` that has other keys and no `packages`. VAT reads the string entries (none for a non-array; the root only for the missing `packages`) | Write the list as an array of strings |
| `WORKSPACE_ROOT_REFUSED` | One root's workspace rows are refused (a refusal below) while another root answers. The refused root has no `workspace_packages` or `workspace_dependencies` rows; this row, at the refusing file, carries the refusal's code leading its message, then the message and the fix | The refusal's own fix |
| `WORKSPACE_ROOT_MAY_BE_ABOVE` | The analysis root declares no workspace, holds a `package.json`, and sits below its repository's git top level, so a workspace above it may hold its packages; the relations have no rows for the root. Path `.` | Run VAT with the workspace root as its analysis root, if there is one |

Its **refusals** refuse one root's rows. When no root of the run has a `workspace_packages` row,
the family refuses (all three relations, published as `RUN_INCOMPLETE` when every refused root's
refusal is one a rerun may answer, and `INPUT_UNREADABLE` otherwise, with the step's code
leading the message), since an empty answer would read as "no workspace". When another root
answers, the statement answers too, and the refused root's gap is its `WORKSPACE_ROOT_REFUSED`
condition: to a query, that root has no package or dependency rows and one condition row. A check
that reads a refused relation has the refusing file as its finding's `location`.

| Code | What | Fix |
|---|---|---|
| `WORKSPACE_ROOT_NO_ROWS` | The root `package.json`, or a `pnpm-workspace.yaml` pnpm reads, has no rows this run, so the root's membership is unknown | The file's `DATA_FILE_NO_ROWS` fix, word for word: fix the file; make it smaller or simpler (a cap its bytes reach, or a heap or stack cap: the same every run); run again (a time cap, a parse worker that died, a file that changed or vanished, a busy path or a machine out of open files: the only causes the family refusal publishes as `RUN_INCOMPLETE`); or the filesystem fault's own fix |
| `WORKSPACE_DUPLICATE_KEY` | `pnpm-workspace.yaml` repeats `packages` or a key beneath it, the one key the step reads; pnpm's js-yaml refuses it. `data__values` still answers with the last value | Remove the repeated key |
| `WORKSPACE_MERGE_KEY` | `pnpm-workspace.yaml` has a `<<` merge key beneath `packages`, or at the top level of a file with no `packages` key of its own (the merge may supply it); js-yaml merges it, VAT's rows hold it literally | Write the merged keys out |

**Known limits** of the workspace step, each a rule VAT does not model rather than one it guesses at:

- **What an install links** is not modelled: `targetPath` names a member, and whether an installer
  links it or fetches the registry's copy is outside the repository.
- **pnpm 12** (a Rust rewrite) parses `pnpm-workspace.yaml` with serde_saphyr, not js-yaml, so the
  duplicate-key and `<<` refusals rest on js-yaml's rules; from 12.7 it ignores manifests under its
  store and cache directories.
- **bun's negation.** A `!` pattern does not remove, under bun, a directory another pattern lists
  by its exact path; VAT removes it, as npm and pnpm do.

**tsconfig relations.** The tsconfig resolve step (`tsconfig_invocations`, `tsconfig_references`,
`tsconfig_closure`, `tsconfig_configs`, `tsconfig_extends`, `tsconfig_files`, `tsconfig_paths`,
`tsconfig_conditions`, `packages/resources/src/projection/tsconfig-step.ts`) parses the configs the
`package.json` scripts invoke and those `resources.typescript.configs` declares, and their `references` closure, with the TypeScript VAT vendors,
over git content only. Its **conditions** are rows of `tsconfig_conditions`; the relations still
answer:

| Code | What | Fix |
|---|---|---|
| `TSCONFIG_INVOKED_MISSING` | A script names a tsconfig file that is not git content. At the `package.json`; the invocation row's `config` is null | Point the script at a config that exists, or commit the config |
| `TSCONFIG_INVOKED_UNKNOWN` | A script runs a compiler whose project the script text does not settle: a `cd` earlier in the script or a launcher option that changes the directory, an argument the shell expands or a response file, a bare compiler with no `tsconfig.json` at or above the package inside the root, or a compiler after a word not known to pass its arguments on (`concurrently tsc "node server.js"`, `npm-run-all tsc`) (`kind` `unsettled-project`); or a script names a compiler in text that is not read as commands: a word that holds more than a name (`"tsc -p a"`), a command substitution, or the text from a here-document, a here-string, a process substitution or an unclosed quote on (`kind` `unread-command`, or `printed-text` for an argument of `echo` or `printf` in a script with no pipe). Scripts are read by the rules of `sh`, not `cmd`. At the `package.json`; there is no invocation row | Name the project with `-p` from the package's own directory, or accept that the script is not covered |
| `TSCONFIG_REACHES_OUTSIDE_GIT` | A literal `files` entry, or an `include` entry with no `*` or `?`, names a path that is not git content (`kind` `files-entry` or `include-entry`, `reached` the path). At the config; the path is not a member | Commit the file, or remove the entry |

Its **refusals** refuse every `tsconfig_*` relation together (published as `INPUT_UNREADABLE`, or
`RUN_INCOMPLETE` when a file was refused this run or the parse was stopped by a limit of the run or a worker that died, with the code leading the message). A file a
config needs that is not routed refuses `DATA_REQUEST_UNROUTED` (above); one with no rows refuses
with its own pair code. Each refusal names the file it is about (the config; the `package.json` for
`TSCONFIG_INVOKED_OUTSIDE_ROOT`; the entry as written for `TSCONFIG_DECLARED_OUTSIDE_ROOT`) and its remedy.
When several configs of one step refuse (the invoked projects outside the root, the declared configs
that are not git content, or one level of the walk over `references`, those that cannot be read
first), the message names up to five more, each with its code, and counts the rest. Not named until
the others are fixed: a config only a broken one references, and, when an `extends` target or a
`package.json` cannot be read or a text is past a document limit, the configs of that level that
were read. A check that
reads a refused relation has the first config as its finding's `location`, or, for a project outside the root, the
`package.json` whose script names it. A path is classified as outside the analysis root
from the paths TypeScript asked about, never from its diagnostic text. A run with no git answer is
refused by the git snapshot's own code, never one of these, and `git_content` has no code of its
own.

| Code | What | Fix |
|---|---|---|
| `TSCONFIG_PARSE_ERRORS` | TypeScript parses a demanded config with an error, reading only git content: an `extends` target that is not git content (TS6053, or TS5083 for a missing `.json`), a package-name `extends` that names no workspace member the config's own manifest, or a workspace manifest above it, declares (the only `node_modules` paths that exist are those members' links, read as the member's own git content), no inputs (TS18003, whatever its cause) | Fix the config so it parses with every file it reads in git content under the analysis root |
| `TSCONFIG_EXTENDS_OUTSIDE_ROOT` | A demanded config's `extends` chain reaches a path outside the analysis root | The analysis root is the nearest `vibe-agent-toolkit.config.yaml` at or above the command's `[path]`, else the git root: declare the config at the repository root, or remove the sub-root's own config |
| `TSCONFIG_INPUTS_OUTSIDE_ROOT` | A demanded config's `files` or `include` reach a path outside the analysis root | As `TSCONFIG_EXTENDS_OUTSIDE_ROOT` |
| `TSCONFIG_REFERENCE_OUTSIDE_ROOT` | A demanded config references a project outside the analysis root | As `TSCONFIG_EXTENDS_OUTSIDE_ROOT` |
| `TSCONFIG_INVOKED_OUTSIDE_ROOT` | A script compiles a project (`-p`, or a build-mode positional) outside the analysis root | As `TSCONFIG_EXTENDS_OUTSIDE_ROOT` |
| `TSCONFIG_DECLARED_OUTSIDE_ROOT` | A `resources.typescript.configs` entry is under no analysis root (only the root and the config file's directory are compared by real path; the rest of the entry as written). At the entry as written, in the step of the root holding the project config, after that root's `TSCONFIG_INVOKED_OUTSIDE_ROOT` and before anything is read; roots run in order, so the first root to refuse names the family's refusal | Move the config under the analysis root, or remove it from `resources.typescript.configs` |
| `TSCONFIG_DECLARED_MISSING` | A `resources.typescript.configs` entry names a file that is not git content: absent, gitignored, under `node_modules` (a `node_modules` link included), or a case-only misspelling (on every volume, as for a `tsc -p` argument). The entry names its config as a `-p` argument does: a directory means its `tsconfig.json`. At that config's root-relative path, in the step of the root holding it, after that root's `TSCONFIG_DECLARED_OUTSIDE_ROOT` and before any `references` target is checked. A refusal, not a condition (unlike `TSCONFIG_INVOKED_MISSING`): a declaration is an explicit request | Commit the config, or fix the path |

**Resolved import graph relations.** The TypeScript resolve step (`ts_import_targets`,
`ts_program_files`, `ts_import_conditions`, `packages/resources/src/projection/ts-resolve-step.ts`)
resolves every reference of every file of the configs the `tsconfig_*` family demands, with the
TypeScript VAT vendors, over git content only. Its **conditions** are values of
`ts_import_conditions.code`, never registry finding codes; the relations still answer, and neither
refuses a statement:

| Code | What | Fix |
|---|---|---|
| `TS_OUTPUT_REDIRECT_AMBIGUOUS` | A reference resolved to an output path that the run's output map maps from two sources (two demanded configs, or `x.ts` and `x.tsx` in one config). At the reference (`config`, `path`, `ordinal`); its `ts_import_targets` row is `unresolved`, and `message` names both sources | Give the output one source: rename one of `x.ts` and `x.tsx`, or give the two configs different output directories |
| `TS_VERSION_SKEW` | A workspace manifest declares a `typescript` (protocol `npm`) whose lowest version's major differs from the major of the TypeScript VAT answers with. One row per root, with `config`, `path` and `ordinal` null; `pinnedMajor` is read from the loaded module, `declaredMajors` lists every declared major, `manifests` counts the manifests that differ. A range with no major (`latest`, `*`, a `workspace:`, `link:`, `file:` or `catalog:` range) says nothing, and the project's own `typescript` is never loaded or read | None needed: the rows follow VAT's TypeScript, and the project's compiler may resolve differently. Move the project to `pinnedMajor` for answers that match its own build |

Its **refusals** refuse all three relations together, published as the tsconfig family's are
(`INPUT_UNREADABLE`, or `RUN_INCOMPLETE` when the cause was decided by this run, the code leading
the message): the tsconfig family's own refusal, as it stands; a file a demanded config's program
reaches (a root file, or a `file` target) with a TypeScript or JavaScript extension that is not
routed as `ts` (`DATA_REQUEST_UNROUTED`: unrouted, `exclude`d or under `node_modules`) or that has
no rows (its own pair code, such as `TS_PARSE_ERROR`); and a `package.json` TypeScript reads while it
resolves that has no rows (its own pair code). Each names the config, the file and the remedy. An
unresolved reference is a row, never a refusal.

### TypeScript instance codes

The `ts` instance turns routed TypeScript and JavaScript files into the `ts__*` relations and
`ts_imports` (`packages/cli/docs/resources.md`, `vat resources query`), one row set per content key
and variant. It has no conditions: a file has rows or it has none. Its pair codes are the `code`
column of `ts__routes`, with the [states the data instance defines](#data-instance-codes) for
every instance. As there, neither failing state is stored, every `ts__*` relation and `ts_imports`
answer from the `facts` pairs, and each pair that is not `facts` is one
[`TS_FILE_NO_ROWS`](#vat-resources-check-and-query-data-findings-never-overridable) error at its
path, once per run of a verb whose statements name a `ts__*` relation or `ts_imports`; it fails the
run (exit 1).

| Code | State | What |
|---|---|---|
| `TS_PARSE_ERROR` | defective | TypeScript's parser reports a diagnostic for the file under its variant: syntax its grammar does not accept, JSX in a file routed as `ts` (as tsc refuses it; rename it `.tsx`), or syntax newer than the TypeScript VAT ships. Any diagnostic refuses the rows, because the parser recovers by building a tree anyway, and a recovered tree can invent or drop an import. The message names the first diagnostic's code (`TS1109`), line and column, never source text. The variant decides the grammar: the same bytes can parse as `dts` and fail as `ts` (`export {};` then a bare `await;`). TypeScript-only syntax in a file routed as `js` is not a parse diagnostic, so that file has rows describing the syntax as written. Under `js` the legacy literals of sloppy-mode JavaScript (an octal literal `0755`, an octal escape `'\07'`, a decimal with a leading zero `08`: TS1121, TS1487, TS1489) are grammar-only reports and do not refuse the file; the same bytes under `ts`, `tsx` and `.d.ts` do, and an HTML-like comment (`<!--`, reported as TS1109) refuses under every variant. Fix the file, or route it away with `exclude` in `resources.extractors.ts` |
| `BLOB_NOT_TEXT` | defective | As for the data instance |
| `PARSE_LIMIT_EXCEEDED` (input, output rows, output bytes, depth) | defective | The file breaches a document cap its bytes decide (the caps a markdown document is held to, not the data instance's larger ones). Depth is the deepest nesting of `(`, `[`, `{` and template substitutions, counted by TypeScript's scanner before the parse, so a file nested past `outputDepth` is refused before anything recurses. A `/` is rescanned as a regular-expression literal when the previous significant token cannot end an operand, so a bracket inside a regex literal is not counted. What the scan still cannot tell from code is JSX text, and a `/` after `)`, `]`, `}` or `>`, which it reads as division (the count can run high); after a non-null `!` (`a! / (`) it reads the `/` as starting a regular expression, since `!` is more often logical not (the count can run low), so a bracket there can move the count. A count that is too high refuses a file the parser would read (this refusal); one that is too low leaves the parse to the stack guard, which refuses it (the stack case below). Never wrong rows |
| `PARSE_LIMIT_EXCEEDED` (time, heap, stack, rows held) | refused | As for the data instance. A file whose nesting the scan does not count (deep JSX, a long chain of unary operators or arrow functions) can overflow the parser's stack within `outputDepth`: this stack case |
| `PARSE_WORKER_DIED`, `BLOB_CONTENT_CHANGED`, `BLOB_UNREADABLE` | as for the data instance | As for the data instance, with `resources.extractors.ts` as the block to route a file away in |

A declared `resources.extractors.ts` block that routes no file in the bound extent refuses the run
`CONFIG_INVALID` when a statement names a `ts__*` relation or `ts_imports`, unless it sets
`allowEmpty: true`. The block has no `include`: the extension decides, so there is no inert-glob
finding. A script on the credentials list (`.env.js`) is not routed, whatever its extension: it has no
row in `ts__routes`, and is one [`TS_CREDENTIAL_FILE_NOT_ROUTED`](#ts_credential_file_not_routed) warning.

### QA-snapshot invariants

Internal to the pipeline-oracle harness under `packages/cli/src/qa-snapshot/` (the union in
`types.ts`, produced only by `invariants.ts`). They are violations of a capture, not findings about
an adopter's tree, and surface only when a maintainer runs the oracle harness.

| Code | What |
|---|---|
| `BUILD_ERROR` | A lane's production builder threw; its counts are 0 because nothing ran, not because the corpus is empty |
| `RESTATEMENT_DRIFT` | The crawl restated in `pipeline-oracles/lanes.ts` disagrees with the builder it claims to describe |
| `KEY_DISAGREEMENT` | Paths sharing one content key produced parses that disagree — a content-addressed cache over this pipeline would be unsound |

### Process warnings

Node process warnings (`process.emitWarning`) that VAT raises at most once per loaded copy of VAT. They are not
findings: no report carries them, nothing overrides them, and they never change an exit code.

| Code | What |
|---|---|
| `VAT_PARSE_NO_COLLECTOR` | VAT's parse threads got no full garbage collection: V8's `--expose-gc` was refused, or was cleared while a thread set it up (by the host, another copy of VAT, or a contending thread on a starved host — the Residual section of `packages/resources/src/parse-collector.ts` lists every way). A reused parse thread whose heap has grown past its bound is replaced by a fresh one instead of collected. Parses stay correct; a large scan may run slightly slower |
| `VAT_GIT_MEMBERS_PARTIAL_CLONE` | The repository is a partial clone, or git gave no answer to the partial-clone probe so it may be one (the notice then says "may be a partial clone"), and the installed git is older than 2.45, which has no `--no-lazy-fetch`, so reading its objects could fetch them from the remote. VAT keys and reads the repository's files from disk instead of from git, and shows this notice once per repository. Results are unchanged; a one-file edit costs a read of every file again. Upgrade to git 2.45 or later to read from git |

## Migration from `ignoreValidationErrors`

| Old | New |
| --- | --- |
| `ignoreValidationErrors: { CODE: "reason" }` | `validation.severity: { CODE: ignore }` |
| `ignoreValidationErrors: { CODE: { reason, expires } }` | `validation.severity: { CODE: ignore }` for code-wide silence, OR `validation.allow: { CODE: [{ paths, reason, expires }] }` for scoped allow entries with re-review on expiry |
