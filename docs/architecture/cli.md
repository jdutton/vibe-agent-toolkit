# CLI Architecture

**Command:** `vat` (Vibe Agent Toolkit)
**Status:** In Development

## Overview

The `vat` CLI provides command-line access to vibe-agent-toolkit capabilities for both humans and AI agents. The architecture is based on proven patterns from vibe-validate, emphasizing:

- **Human and Agent Friendly**: YAML output readable by both
- **Scoped Commands**: Namespaced by package (e.g., `vat resources`, `vat rag`)
- **No Backward Compatibility Initially**: Free to evolve until explicitly stated
- **Schema-Based**: Zod schemas with JSON Schema exports
- **Cross-Platform**: Works on Windows, macOS, Linux

## Package Structure

### Umbrella Package: `vibe-agent-toolkit`

User-facing package that provides the `vat` command, and `vibe-agent-toolkit/authoring`, which an
adopter's modules import: `defineMap`, `defineReduce` and their types. `vibe-agent-toolkit/testing` runs one map, one reduce or one check in an
adopter's tests; the check half is `@vibe-agent-toolkit/cli/testing`.

**Installation:**
```bash
npm install -g vibe-agent-toolkit
```

**Responsibility:** Lightweight delegation to `@vibe-agent-toolkit/cli`, and the published address of the
authoring types: `src/authoring.ts` has what a map receives, and the rest live in `@vibe-agent-toolkit/schema`

### Implementation Package: `@vibe-agent-toolkit/cli`

Contains all CLI logic and command implementations.

**Directory Structure:**
```
packages/cli/
├── src/
│   ├── bin.ts                   # Main entry (Commander setup)
│   ├── bin/
│   │   └── vat.ts              # Smart wrapper (context detection)
│   ├── commands/
│   │   ├── resources/          # Resources command group
│   │   ├── rag/                # RAG commands
│   │   └── skills/             # Skills commands
│   ├── utils/
│   │   ├── logger.ts           # stderr logging
│   │   ├── project-root.ts     # Root detection
│   │   ├── config-loader.ts    # Config merging
│   │   └── output.ts           # YAML/stream management
│   └── index.ts                # Public API exports
└── dist/                        # Compiled output
```

**Dependencies:**
- `@vibe-agent-toolkit/resources` - for resource commands
- `@vibe-agent-toolkit/utils` - shared utilities
- Future: `rag`, `agent-skills`, etc.

**Technology:**
- Commander.js for command structure
- TypeScript compiled to ESM
- Zod schemas for validation
- Cross-platform Node.js APIs

## Why the CLI Layer Stays Dumb

The CLI package sits at the top of the dependency chain — no other package can depend on it.
Putting logic in the CLI that other packages need creates an impossible dependency situation:

- Other packages can't depend on CLI (circular dependency)
- Logic gets duplicated across packages (DRY violation)
- Changes require coordinating multiple packages

The rule itself (what CLI should/shouldn't contain) lives in
[`packages/cli/CLAUDE.md`](../../packages/cli/CLAUDE.md#the-cli-must-remain-dumb) — this section
is the rationale and worked example behind it.

### The Right Place for Logic

| Logic Type | Wrong Place | Right Place | Why |
|------------|-------------|-------------|-----|
| Find a skill's package root | CLI | agent-skills or utils | Every caller of the packager needs it, not only the CLI |
| Determine default output path | CLI | agent-skills | The packager knows where its bundles go |
| Validate skill frontmatter | CLI | agent-skills | Validation used by all consumers |
| Parse YAML | CLI | utils | Common across many packages |
| Format user messages | CLI | ✅ CLI is fine | This is CLI-specific UX |

### Self-Hosting Consideration

Remember: **Other repos won't have packages/cli/**. A package that needs to build its skills itself can depend on `@vibe-agent-toolkit/agent-skills` directly. The CLI is just one convenient way to invoke the build - not the only way.

## Context Detection

### Hybrid Approach

Provides explicit control when needed, automatic detection otherwise.

**Priority order:**
1. **`VAT_BIN`:** an explicit path to a built `dist/bin.js`, highest precedence. A path that
   does not exist, or that names the wrapper itself (`dist/bin/vat.js`, which would re-resolve
   and spawn itself forever), is a hard error (exit 2) — never a silent fall-through to a lower
   priority.
2. **`VAT_ROOT_DIR`:** a monorepo checkout root. `<root>/packages/cli/dist/bin.js` must already
   be built, or this is a hard error (exit 2) — it no longer falls through to dev/local/global
   resolution the way an unbuilt `VAT_ROOT_DIR` used to.
3. **Dev mode:** Detect if running inside vibe-agent-toolkit repo
4. **Local install:** Walk up from project root to find `node_modules/@vibe-agent-toolkit/cli`
5. **Global install:** Use globally installed version

`VAT_TEST_ROOT` is orthogonal to this list: it only changes the directory priorities 3–4 start
their detection from — it never names a binary, and it has no effect once `VAT_BIN` or
`VAT_ROOT_DIR` is set. For every `VAT_*` variable above, an empty string is treated as unset.

### Implementation

Context detection in `packages/cli/src/bin/vat.ts` spawns the actual CLI with `VAT_CONTEXT` environment variable set to `dev`, `local`, or `global`.

**Version Display:**

```bash
# Dev mode
vat --version → 0.1.0-dev (/work/vibe-agent-toolkit)
                 binary: /work/vibe-agent-toolkit/packages/cli/dist/bin.js

# Local install
vat --version → 0.1.0 (local: /path/to/project)
                 binary: /path/to/project/node_modules/@vibe-agent-toolkit/cli/dist/bin.js

# Global install
vat --version → 0.1.0
                 binary: /usr/local/lib/node_modules/vibe-agent-toolkit/…/dist/bin.js
```

The `binary:` line is unconditional and derived from the entry module itself, not from the cwd.
The context label above it *is* cwd-derived, so the same build invoked by absolute path from
another repo reports `global` and would otherwise print a version indistinguishable from the
released one — which is precisely the situation every adopter delta test runs in.

## Command Structure

### Namespace Pattern

Commands are scoped by package name for scalability:

```bash
vat resources scan [path]       # Resource discovery
vat resources validate [path]   # Resource validation
vat rag ...                     # RAG commands
vat skills ...                  # Skill commands
vat validate                    # Run all configured source validators (resources, their checks, skills)
```

### Command Groups

Each package gets its own command group:
- `resources` - Markdown/HTML parsing and validation
- `rag` - Document chunking, embedding, retrieval
- `skills` - Claude skill packaging and testing

### Project Root Detection

Walk up directory tree until finding:
- `.git` directory, OR
- `vibe-agent-toolkit.config.yaml`

Either indicates project root.

### Command File Structure

```typescript
// commands/mycommand.ts
import { buildReport, toFindings } from '@vibe-agent-toolkit/schema';

import { endWithRefusal, endWithReport, NOTHING_FINISHED, refusalCodeOf } from '../utils/document-writer.js';

export async function myCommand(pathArg: string | undefined, options: MyCommandOptions): Promise<void> {
  const format = options.format ?? 'yaml';
  const gate = { strict: options.strict === true };
  try {
    // 1. Validate inputs — a mistake is `throw new CommandRefusalError('USAGE_INVALID', …)`
    // 2. Process
    const report = buildReport({ examined, findings: toFindings(issues), data, gate });
    // 3. The writer validates, renders and exits on the code the document derives
    endWithReport('my command', report, format);
  } catch (error) {
    endWithRefusal('my command', refusalCodeOf(error), error, format, gate, NOTHING_FINISHED);
  }
}
```

The verb must be registered in `PUBLISHED_SHAPES` (`src/report-schemas.ts`) — see "The report
contract" below.

## Configuration

### Project-Level Config

**File:** `vibe-agent-toolkit.config.yaml` (at project root)

**Purpose:** Defaults for the entire project (its skills, resources and RAG stores)

**Example:**
```yaml
resources:
  include:
    - "docs/**/*.md"
  exclude:
    - "node_modules/**"
    - "**/test/fixtures/**"
  # Optional per-code severity overrides (error | warning | info | ignore).
  validation:
    severity:
      EXTERNAL_URL_DEAD: ignore
      FRONTMATTER_SCHEMA_ERROR: error
```

## Output Strategy

### YAML by Default

Commands output YAML on stdout (readable by humans and agents); `--format json` renders the same
document. A report verb's document is the envelope described under
[The report contract](#the-report-contract):

```yaml
---
status: ok
examined: 12
findings: []
summary: { errors: 0, warnings: 0, info: 0 }
gate: { strict: false }
durationMs: 234
data: { ... }
```

### Dual Output for Findings

A verb that finds something publishes it twice: in full in the stdout document, and for a reader on
stderr. Both spell a finding with the one formatter, `formatFindingLine` in
`packages/cli/src/utils/issue-rendering.ts`; a flat-findings lane prints them through
`reportFindings`, which puts every error first and adds warnings and info only under `--verbose`
(`vat resources validate`, `vat resources check -v`, the orchestrators' delegated phases, and
`vat verify`'s built-in phases). A lane with no `--verbose` passes `verbose: true` and always prints
every finding: `vat ard emit`, `vat rag index`, `vat okf validate`,
`vat audit settings`, `vat claude plugin uninstall` and `vat skills build --skill`'s refusal.

A leftover (`TREE_CLEANUP_INCOMPLETE`: something a run made and could not remove) is said by the
one path that publishes it, never by a verb: `writeDocument`, `endWithForwardedDocument`,
`writeLegacyDocument` (for any legacy document that carries a `findings` list) and
`writeExternalDocument` (for the leftovers in an org payload's top-level `warnings`) each print every
leftover the document carries, once, at every verbosity, on every verb — `FINDINGS_NOT_ON_STDERR`
verbs included. `reportFindings` skips them, so a
verb that prints its findings cannot print a leftover twice, and verbs only build them
(`leftoverIssue`, `leftoverIssueOf`, `leftoverIssuesOf`, `leftoverIssuesOfWarnings`). The lanes
`findingsGoToStderr` excludes are excluded for leftovers too: the generic `--format text` document,
which already lists them, and a supervised child, whose supervisor publishes and says them. A
leftover that IS the refusal (`endWithLeftoverRefusal`) is said once, as the refusal's message —
never also as a finding line. A refusal prints its message first, then the finished work's findings,
then its leftovers. Its message is said exactly once, whichever writer publishes the error report
(`announceErrorOf`) — a report a verb built itself included — except by a supervised child, whose
supervisor says it when it forwards the document. A run-integrity refusal the document writer adds, the writer prints itself, once.
Verbs whose stderr does not yet say their other findings this way are listed in
`FINDINGS_NOT_ON_STDERR` (`packages/cli/test/system/test-helpers/exit-code-matrix.ts`), which the
exit-code matrix asserts both ways. Each entry states the one output mode it speaks for and where its
`findings` scenario runs (some only where a directory listing can be denied); `vat skill review` is
exempt under `--yaml` only — its default mode says every finding as the shared line.
A verb whose `--format text` document is the generic rendering, one line per finding
(`vat resources validate`), carries none on stderr under that format, because stdout already is
these lines. A verb with its own text rendering (`vat ard emit`, whose text document is one summary
line) prints its findings on stderr under every format. `findingsGoToStderr` in
`packages/cli/src/utils/document-writer.ts` is that one rule. See
[The report contract](#the-report-contract).

#### Finding lines (stderr)

```
  docs/README.md:15:25: error: Link target not found: ./missing.md [LINK_BROKEN_FILE]
    Fix: Point the link at an existing file.
  SKILL.md (frontmatter.name): warning: Name is not kebab-case [SKILL_NAME_NOT_KEBAB_CASE]

1 warning/info finding(s) not shown — re-run with --verbose, or read the report on stdout, which lists every finding.
```

**Format:** `location:line:column (field): severity: message [CODE]`, each part of the anchor present
only when the finding carries it; a fix on the next line, two spaces deeper. A flat list
(`reportFindings`) indents each finding two spaces; a grouped report indents it beneath its heading,
and the fix stays two spaces deeper than its finding.

Only `error` findings fail the run, so the severity is what tells a reader
which lines they have to act on.

**Purpose:**
- vibe-validate can extract immediately
- Works with existing error extractors
- Standard across test frameworks

#### YAML Structure (stdout)

```yaml
---
# status: ok (nothing found) | findings (anything found, at any severity) |
# error (the run could not finish). summary counts findings by severity.
status: findings
examined: 12
findings:
  - code: LINK_BROKEN_FILE
    severity: error
    message: "File not found: docs/missing.md"
    location: docs/README.md
    line: 15
summary: { errors: 1, warnings: 0, info: 0 }
gate: { strict: false }
data: { root: /abs/path/to/project, collections: {} }
```

**Purpose:**
- Structured data for agents
- Rich metadata (error types, context)
- Machine-parseable

### Stream Management

**Critical pattern to prevent YAML corruption:**

```typescript
// 1. Write complete YAML to stdout
process.stdout.write('---\n');
process.stdout.write(yamlOutput);
process.stdout.write('---\n');

// 2. Flush stdout explicitly
await new Promise<void>((resolve) => {
  if (process.stdout.writableNeedDrain) {
    process.stdout.once('drain', resolve);
  } else {
    resolve();
  }
});

// 3. NOW write to stderr
process.stderr.write(errorOutput);
```

**Why:** Prevents corruption when `2>&1` is used in shell commands

### Logging Guidelines

- **stderr only:** Human-facing logs, warnings, debug info
- **stdout only:** YAML/JSON structured output
- **Never mix streams**

## Documentation & Help

### Verbose Help Pattern

Comprehensive markdown output for documentation:

```bash
vat --help --verbose              # All commands, full docs
vat resources --help --verbose    # Resources commands only
```

**Output includes:**
- Command purpose and description
- What it does (step-by-step)
- Options and flags
- Exit codes (`ExitCode`: 0 = nothing at error severity, 1 = findings, 2 = the command could not do its job)
- Files created/modified
- Examples with bash code blocks
- Error guidance

### Help Registry

Dynamic loading pattern to avoid startup overhead:

```typescript
type VerboseHelpLoader = () => Promise<() => void>;

const verboseHelpRegistry: Record<string, VerboseHelpLoader> = {
  'resources': async () => {
    const { showResourcesVerboseHelp } =
      await import('./commands/resources/help.js');
    return showResourcesVerboseHelp;
  },
};
```

Each command group exports its verbose help function.

### Markdown-Based Documentation

**Location:** `packages/cli/docs/*.md`

**Architecture:**
- Markdown files are the single source of truth for verbose help
- Loaded at runtime by `help-loader.ts` utility
- Included in published npm package via `files` array
- No code generation or duplication needed

**Files:**
- `packages/cli/docs/index.md` - Root verbose help (`vat --help --verbose`)
- `packages/cli/docs/resources.md` - Resources verbose help (`vat resources --help --verbose`)

**Benefits:**
- Documentation never drifts from CLI behavior (single source)
- Easy to edit without rebuilding
- Browsable on GitHub and npm
- No build-time documentation generation needed

## Resources Commands

### `vat resources scan [path]`

**Purpose:** Intelligent discovery of markdown resources

**Behavior:**
- Scans directory for markdown files (vat-aware discovery)
- Shows what files would be validated, and helps decide inclusions/exclusions before validation
- Publishes the report envelope: `examined` is the number of files scanned; a scan has no finding
  of its own, so a scan of NOTHING is the writer's `RESOURCE_CHECK_BROKEN` at exit 1 — it is not a
  population. Exits 0 when it scanned at least one file, 2 when it could not run
- Defaults to project root if no path provided
- The lab's population facet reads it: the count from `examined`, the population from `data.files`

**Example output (`--verbose`):**
```yaml
---
status: ok
examined: 12
findings: []
summary: { errors: 0, warnings: 0, info: 0 }
gate: { strict: false }
durationMs: 234
data:
  root: /abs/path/to/project
  extentSource: git
  collections: {}
  files:
    - path: docs/README.md
      links: 5
      anchors: 3
      contentKey: markdown.sha256.e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

### `vat resources validate [path]`

**Purpose:** Strict validation with error reporting

**Behavior:**
- Validates discovered resources (link integrity, anchors, structure)
- Publishes every finding flat, `location` relative to `data.root`; `examined` is the number of
  resources validated
- Exits on the code the document derives: 0 with no error-severity finding, 1 with one (or when
  nothing was validated), 2 when the run could not finish
- `--collection` scopes the whole report — findings, `examined`, exit code — to that collection
- Defaults to project root if no path provided
- CI/CD gate; also a phase of `vat validate` and `vat verify`, which fold its report into their
  own (see "The orchestrators" below)

**Error output:**
```yaml
---
status: findings
examined: 12
findings:
  - code: LINK_BROKEN_FILE
    severity: error
    message: "File not found: docs/missing.md"
    location: docs/README.md
    link: ./missing.md
    line: 15
summary: { errors: 1, warnings: 0, info: 0 }
gate: { strict: false }
durationMs: 456
data:
  root: /abs/path/to/project
  collections: {}
```

### `vat resources query <sql> [path]`

**Purpose:** Ask the resource projection one read-only SQL question

**Behavior:**
- `examined` is the POPULATION the statement ran over, never the rows it selected: zero rows over a
  populated tree is `ok` (an empty answer is an answer); a population of nothing is refused
- `data.columns` names the result columns even when no row was selected; `data.rows` holds the rows
  exactly as SQLite holds them; `data.population` / `populationSecs` are the cache tell, `data.lensPopulation` the lenses' one
- A statement the store refuses (not a query, a second statement, an unbound `?`, a name the schema
  lacks) is `USAGE_INVALID` by its code, `PROJECTION_STATEMENT_REFUSED`, never by its message
- `--budget <seconds>` is opt-in, with no default: without it (or with `--budget 0`) the statement
  runs in the operator's process exactly as before, with no second process and
  `query-supervision.ts` never loaded. With it, the run goes to `vat resources check`'s supervisor
  (`superviseRun`, keyed by verb): a child running the same verb under `--supervised-by`, killed
  after that long without progress, its answer handed over on a pipe of its own. A run killed or dead before it finished has no answer, so it is
  refused as `RUN_INCOMPLETE`, exit 2, never published as a partial result. The child writes
  `started`, the population line and `statements-complete`, so the refusal says where it stopped;
  one statement is one unit, so a healthy statement slower than the budget is killed too

### `vat resources check [path]`

**Purpose:** Run the project's own assertions over its resource projection, as a gate.

A query answers a question once. A question worth asking twice is a rule, and a rule that lives in
someone's shell history is not enforced — it decays into a comment. This verb runs the statements a
project wrote into `resources.checks` plus VAT's own built-in set, turns each violating row into an
ordinary validation finding, and exits non-zero when any of them is an error. That is the whole
difference between `vat resources query` and this, and it is the difference between a tool and a gate.

The invariants below are load-bearing; `packages/cli/src/commands/resources/check.ts` implements
them and points here.

#### 🔑 Four ways to check nothing, all of them refusals

VAT ships no schema version, so a renamed column simply breaks a check's SQL. The tempting handling
— log it and carry on — is the one thing this must never do: a check that stopped running looks
exactly like a check that passed, and the project keeps reporting green over an assertion nobody is
making any more. Four situations collapse to that same shape, and all four are reported at **error**
severity under one non-overridable code, `RESOURCE_CHECK_BROKEN`:

| Situation | Mechanism |
|---|---|
| A statement will not run | reported with the columns the projection actually has, from the `catch` in `runUnits` |
| The corpus enumerated empty | `checksRun` counts RULES, so nothing counted the ROWS; `membersEnumerated` is published and a run over zero members refuses (`emptyCorpusFinding`) |
| `--check <name>` matched nothing | `requireKnownCheck` refuses before the crawl, naming the declared set |
| Not one check executed at all | `noCheckRanFinding`, derived in `buildCheckOutputData` |

The empty-corpus case is the one that shipped: a broad `.gitignore`, a shallow or sparse CI
checkout, or a root that resolved somewhere else ran every declared check over nothing and reported
a passing status (`status: success` in the build that shipped it; `ok` today) on exit 0 with empty stderr. Population declines ignored members rather than
flagging them, so the tables held no trace of it either.

The fourth case changed meaning once a DEFAULT SET existed. `checksRun` counts the built-in set plus
whatever the project declared, so an absent `checks:` block no longer produces a zero — and it must
not, because a project with no config has to run the defaults and be able to pass. The refusal now
means what it always literally said: **not one check executed, the defaults included**, which is a
defect in VAT or an emptied default list rather than anything an adopter wrote. Deriving it in
`buildCheckOutputData` is what stops a future edit that empties `BUILTIN_CHECKS` from publishing a
clean document.

⚠️ **What is NOT claimed:** that the step can now always fail. No built-in ships at `error` (one at
`info`, one at `warning`), so a project declaring no checks of its own has a `vat resources check`
step that exits 0 whatever it finds. That is a property of the code's SEVERITY — movable with `resources.validation.severity` —
and not of the denominator, and inventing a second refusal for it would refuse the no-config run the
default set exists to serve. The stderr warning says which situation the operator is in; the
document names every rule that ran in `checks[]`, with `builtin: true` on the ones VAT supplied, so
a deleted `checks:` block is visible in the machine channel rather than only in a warning nothing
parses.

#### A narrowed run answers its check whole and says less about inputs

`--check <name>` runs one check, declared or built in, or each one named when it is given more than once,
and plans from the statements of those alone (`plannedFor`): their `sql` and their `examined`. It hydrates, extracts and
evaluates only the relations they name, so it costs what those checks cost. A built-in plans none; which
listed documents it could not see is told from its SQL twin.

- **The check answers as it does in a full run**: the same findings, codes and severities, the same
  row count and examined count, `RESOURCE_CHECK_EXAMINED_NOTHING` included. A statement reads only
  the relations it names itself (the SQL gate refuses any other), so what a check answers never
  depended on which other checks the run prepared for. A broken check may be worded otherwise: the
  message of one that quotes a relation's name as a string (`FROM 'blobs'`) depends on whether
  another check prepared that relation. The code, severity and exit are the same.
- **Findings about inputs are said only for an instance the check reads**: `DATA_FILE_NO_ROWS`,
  `TS_FILE_NO_ROWS`, `DATA_INCLUDE_GLOB_INERT`, `DATA_CREDENTIAL_FILE_NOT_ROUTED`, for a map it reaches
  `MAP_FILE_NO_ROWS`, `MAP_GLOB_INERT` and `MAP_GLOB_KIND_MISMATCH` (`MAP_UNUSED`, about every check, is a full run's alone), and the
  `CONFIG_INVALID` refusal of a declared instance that routes nothing (with two such instances, it
  names the one the run reads). The run never says a finding a full run does not, and a file's remedy
  is the same in both. A file the population did not admit is said by every run, since every check
  ranges over the population.
- **So a passing narrowed run does not say a full run passes.** The run says that on stderr, once,
  from the process the operator ran (`noteNarrowedRun`). Gate on a full run.
- **A stored per-file row lost from a table the check does not read goes unnoticed**, as in
  `vat resources query`; a full run reads every per-file table, except that no run notices a lost
  lexical reference or harness import.

#### 🔑 No built-in check may be SQL

Every SQL statement this verb runs is adopter-declared: `checkCommand` reads
`config?.resources?.checks` and nothing else for statements. The one way to end that quietly is to
author a built-in as SQL — a default-on rule written as a statement makes the engine, the projection
and the population mandatory for everyone who inherits it, without anybody deciding that. So
**built-ins are TypeScript predicates over the projection's row model.** SQL stays the two places a
user asked for it: this verb's declared checks, and `vat resources query`.

✅ The first built-in is `claude-rule-glob-inert`, in `@vibe-agent-toolkit/resources`'
`builtin-checks.ts`: a for-loop over `claudeRulePatterns`, which the population already holds in
memory. It ships its SQL twin as `sqlTwin` — DOCUMENTATION an adopter copies into their own
`resources.checks` to narrow or re-severity, printed by `--help`, never executed. That is the point
of materialising these facts as tables: the built-in is the default REPORT, and the same question
stays askable by anyone who wants a different answer.

✅ The second is `claude-rule-frontmatter-invalid` (`CLAUDE_RULE_FRONTMATTER_INVALID`), and it
exists because of the first one's blind spot: a rules file whose YAML frontmatter VAT cannot read
produces no `claude_rule_patterns` rows, so the inert check had nothing to read and passed. It reads
`blobs.frontmatterError` and `blobs.frontmatterNotAMapping` for identities tagged `rules-file`
instead — one finding per file. Two reasons fire it: YAML that does not parse (`frontmatterError`),
and a block that parses to a **sequence or a scalar** (`frontmatterNotAMapping`), which has no
`paths:` key to read and used to be indistinguishable from a file with no frontmatter at all.

✅ The third is `claude-rule-link-unchecked` (`CLAUDE_RULE_LINK_UNCHECKED`), and it exists because of
BOTH of their blind spots. VAT realizes no symbolic link's own path, so a `.claude/rules/x.md` that
is a link — or a linked rules directory — has no realization row, no blob and no pattern row, and
both checks above pass on it — while Claude Code loads it when the link's target stays inside the
root, skips it when the target resolves outside, and loads nothing when the link resolves to nothing
([evidence](../external/claude-code-rules-paths-behaviour.md)). It reads the `realization_conditions`
rows the extents record under any declined-link code (`EXTENT_SYMLINK_NOT_REALIZED`,
`EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT`, `EXTENT_SYMLINK_TARGET_UNRESOLVED` or `EXTENT_SYMLINK_TARGET_UNREADABLE`, all `info`, read together through `DECLINED_SYMLINK_CODES`)
and reports the ones at or under a rules directory, or at a
`.claude` directory itself — which carries a rules directory with it while its own path stops short
of the `rules` segment — which is why `BuiltinCheckInput` carries that table, REQUIRED like every
other member.

**A built-in's findings carry an ORDINARY registry code.** A built-in is not a custom check: its
findings carry a `CODE_REGISTRY` code with the registry's own default severity, so
`resources.validation.severity.<CODE>` moves it exactly like every other code VAT emits, through the
identical `resolveFindings` call. The `CUSTOM:<name>` space that `sql-checks.ts` mints is for
ADOPTER-declared statements, whose severity is declared beside them because the registry holds no
entry for a name a user invented; reusing it for a built-in would put a shipped rule in a key space
the schema validates by shape instead of by identity, and a misspelled override would silently reach
nothing.

⚠️ The engine today is `node:sqlite`, built into Node, so what is at stake is not an install — it is
the POPULATION. On an ~11,700-member adopter tree, building the projection is **>99.9%** of a check
run (16.5 s cold, ~1.3 s from the store) against **0.0008–0.004 s** for the statements themselves.
That is exactly the cost "What this does not do" below refuses to put on every adopter's pre-commit
path, and a default-on SQL check would put it there without the decision. The INSTALL cost is
deferred rather than gone: the open question about a columnar engine is a 108 MB platform binding on
a published toolkit, and this invariant is what keeps that question answerable either way.

#### 🔑 The default check set belongs to the pipeline, not to the config file

A directory with no `vibe-agent-toolkit.config.yaml` must run exactly the same default-on checks as
one with a config; config only ADDS to that set or OVERRIDES a severity in it. *"'Default-on error'
is meaningless as a category if being default-on requires a config file to say so."*

That is a constraint on WHERE the defaults live in code, not only on what they are. They cannot be
defaulted into the parsed config object, because an absent config is `undefined` and every default
would vanish with it — for the project that never wrote one, which is the population the category
exists for. The rest of VAT already behaves this way: `vat audit` completes its entire scan first
and reads config only to apply severity overrides, warning and CONTINUING when the file cannot be
read; `loadResourcesWithConfig` hands `vat resources validate` a registry whose built-in validators
run whether `loadConfig` returned a config or nothing.

✅ **Honoured by construction.** `BUILTIN_CHECKS` is a module constant in
`@vibe-agent-toolkit/resources`; `runOutcome` binds it to the projection and hands it to
`runProjectChecks` as `builtins`, a REQUIRED argument beside `checks` rather than a default folded
into either. Nothing on that path reads `config`.

#### Keeping a TypeScript check and its SQL twin: two good reasons, one trap

The proposal was "write the predicate twice, in TypeScript and in SQL, and run whichever is faster".
Two thirds of it are worth having.

✅ **As documentation.** An SQL twin is executable documentation of the row model, and strictly
better than prose about it: prose can describe a column that no longer exists and never say so,
while a statement stops compiling — which this verb reports as `RESOURCE_CHECK_BROKEN` rather than
as a skip.

✅ **As a differential oracle.** Run both over the frozen corpus and assert IDENTICAL findings. That
is the only thing which makes a dual implementation better than a single one rather than worse: two
implementations with no mandatory differential test are simply two places for one rule to be wrong.
Apply it selectively, to genuinely relational checks — done by default, every new rule costs three
artifacts instead of one.

⛔ **As a runtime optimizer — rejected, on two INDEPENDENT grounds.** It would essentially never
choose SQL: `buildResourceProjection` hands the rows back in memory before the run database
exists at all, so the TypeScript arm is a for-loop over data already in hand, and the SQL arm's whole
measured share of a run is the 0.0008–0.004 s above. A scheduler would be choosing between two arms
of the 0.1%. And it reintroduces the dependency through the back door: an optimizer that MAY choose
SQL means SQL MAY be needed at check time, which for anyone shipping the thing is the same as
needed. **Optionality is not a property you can keep while also letting a scheduler reach for the
optional thing.**

#### 🔑 Adopter SQL runs unsandboxed on purpose — and contributed SQL is not adopter SQL

What a statement may BE is gated hard, and documented where it is enforced: `assertIsQuery` and
`detachForeignSchemas` in `packages/projection-sqlite/src/sql-gate.ts` refuse `ATTACH` and `PRAGMA`,
with the measured cross-repository leak that motivated both, and `CHANGELOG.md`'s `--budget` entry
carries why nothing inside this process can interrupt a runaway statement.

The same module gates what a statement may OBSERVE, read off its compiled program rather than its
text: `assertNoIntrospection` prepares `EXPLAIN` and refuses the schema table, every virtual table
but the four JSON walkers (`dbstat`, every `pragma_*` function), and the connection-state functions
`changes()`, `total_changes()` and `last_insert_rowid()`, because a run database holds only the
relations its run named and "which relations exist" would say what the run asked. The parameter
guard refuses every named placeholder, `#` included, and nothing may be attached while a statement
compiles.

Everything PAST those gates is unsandboxed deliberately. A `.sql` file the adopter points their own
config at is adopter code, at the same trust boundary as their eslint config: they wrote it or they
chose to inherit it, and VAT is not the thing standing between a project and its own repository.

🚨 That reasoning covers exactly ONE trust domain, and the rule scoping it is the other half:
**contributed SQL is a reviewed EXAMPLE, never an auto-executed check.** A contribution channel is
third-party text, and a statement arriving through one has none of the "they chose it" the paragraph
above rests on. Ship it as documentation an adopter copies into their own `resources.checks`
deliberately. One paragraph must not be stretched to cover both domains.

#### 🚨 The population is charged to NOBODY, and the clock proves it

A check's published `durationSecs` is the STATEMENT alone. The git tracker, the projection build and
the load into the run database happen ONCE and serve every check in the run, so folding that
shared setup into each rule would make N cheap rules look expensive and make the per-rule numbers sum
to N times a cost paid once. It is published separately instead — `populationSecs` beside
`population` — so a reader reconciles the parts against `durationSecs` rather than inferring the
remainder and attributing it to whichever rule they happen to be reading.

🪤 This repo has already shipped the opposite mistake once, in another instrument: `parse ab`
reported a pooled arm BACKWARDS because its estimate was thread-summed, and the report surfaced no
caveat that would have told the reader. A shared cost silently attributed to one participant is the
same defect wearing different clothes. If you ever want the population inside these numbers, divide
it out explicitly and say so in the field name.

The span is enforced structurally: it is the thunk handed to `timed`, which exists for that reason.
⚠️ `performance.now()`, never `Date.now()` — a rule over a small projection is routinely
sub-millisecond, and a millisecond-granularity clock reports every one as `0`, which reads as "not
measured". 🪤 Exactly one cost record per executed check, on both paths, because `checksRun` is that
list's length; the record is filed before the rows become findings, so nothing between the two can
leave a check unpriced.

#### 🚨 Why the loop announces a check before it can be stopped

The progress sink is told a check is about to run, and told again when it is priced. That ordering is
not decoration: this verb runs adopter-authored SQL unattended, an accidental cross join or an
unterminated `WITH RECURSIVE` runs forever, and NOTHING in-process can interrupt it — the query is
synchronous, it holds the event loop, and `node:sqlite` exposes no interrupt. The supervisor's only
lever is an external `SIGKILL`, which publishes nothing of the killed process's memory. So the name
of the rule that hangs has to be on disk BEFORE it is entered, or it is not recoverable at all.

`vat resources query` spawns only under `--budget`, and `check` always does, because their
operators differ: a check runs unattended in CI, where nobody is there to press Ctrl-C, so its bound
is on by default; a query is typed at a keyboard, where Ctrl-C works (no process running the SQL
installs a signal handler), so its bound is the operator's to ask for.

#### What this does not do

It does not fold into `vat resources validate`. That command is on every adopter's pre-commit path,
and adding a store-backed population to it is a cost and a risk that deserves its own decision with
its own evidence. Wiring this into CI is one line in a workflow; making it unavoidable is not this
change's call to make.

## Build Process

### CLI Package Build

```json
{
  "scripts": {
    "build": "tsc && node ../dev-tools/dist/prepare-bin.js"
  }
}
```

**Steps:**
1. TypeScript compilation: `tsc` generates `dist/`
2. Binary preparation: Copy `dist/bin/vat.js` → `dist/bin/vat`, chmod +x

### Dev Tools

**`packages/dev-tools/src/prepare-bin.ts`**
- Makes CLI binaries executable
- Cross-platform (fs.copyFileSync, fs.chmodSync)

**`packages/cli/src/utils/help-loader.ts`**
- Loads markdown documentation from `packages/cli/docs/` at runtime
- Single source of truth for CLI help
- No build-time generation needed

## Design Patterns from vibe-validate

### What We Mirror

✅ Two-tier wrapper (umbrella → CLI package)
✅ Smart context detection (dev/local/global)
✅ Commander.js structure
✅ YAML-first output on stdout
✅ Logs/errors on stderr
✅ Explicit stdout flushing before stderr
✅ `--help --verbose` → markdown documentation
✅ Runtime markdown loading (no build-time generation)
✅ Cross-platform build tools (Node.js APIs)
✅ Test-format error output (file:line:column: message)

### What We Change

🔄 Single command name (`vat` only)
🔄 Scoped commands by package (`vat resources`)
🔄 Config file: `vibe-agent-toolkit.config.yaml` (verbose, discoverable)
🔄 Explicit context override: `VAT_ROOT_DIR` env var (hybrid approach)
🔄 Version display includes context path in dev mode

## Cross-Platform Requirements

- Use `safePath.join()` / `safePath.resolve()` from `@vibe-agent-toolkit/utils` for all paths (raw `node:path` is a lint error, `local/no-raw-node-path`)
- Use Node.js APIs (fs, child_process) instead of shell commands
- Test on Windows, macOS, Linux in CI
- Handle line endings properly (CRLF vs LF)

## Error Handling

- Exit codes are `ExitCode` from `@vibe-agent-toolkit/schema` — `OK` (0) nothing at error
  severity; `FINDINGS` (1) the run completed and what it examined failed its gate; `ERROR` (2) the
  command could not do its job (usage, environment, internal). A literal `process.exit(n)` is a
  lint error (`local/no-literal-process-exit`).
- 🔑 A verb that publishes a document exits with `exitCodeForReport(document)` — the code is
  DERIVED from the document's `status` and `summary`, never chosen beside it. Choosing it by hand
  is how one outcome shipped with different codes in different verbs. Under `packages/cli/src/`
  the rule's `derived` option refuses naming `ExitCode.FINDINGS` at all and any exit that is not
  `OK`, `ERROR` or a derivation; a child's code is forwarded through `exitCodeOfChild`. No file is
  exempt, and the exit-code matrix proves the derivation by running every envelope verb and
  asserting every external adapter outcome. The matrix is one scenario table
  (`test/system/test-helpers/exit-code-matrix.ts`) run by several spec files —
  `test/system/exit-code-matrix-shard-<name>.system.test.ts`, one per key of `MATRIX_SHARDS`, and
  `exit-code-matrix-path-*.system.test.ts` for the path outcomes — because one file spawning every
  scenario runs past the per-file duration budget. `test/system/exit-code-matrix.system.test.ts`
  asserts what holds them together: the table covers exactly the registered verbs, the shards
  partition the table, and the shard and path files on disk are exactly the declared ones. A new
  report verb needs its scenarios in the table AND a shard.
- Always flush stdout before writing to stderr
- Test format errors must include file:line:column

Every verb ends its failures through the writer (`endWithRefusal`, next section). Build-time scripts that are not `vat`
verbs (`validate-help-files.ts`) throw, and the build runner exits on the uncaught throw.

## The report contract

- **One writer.** Under `packages/cli/src/commands/`, stdout is written by
  `utils/document-writer.ts` and nothing else — `local/no-stdout-outside-writer` refuses
  `process.stdout.write`, the stdout `console` methods and the stdout helpers (called or handed on),
  in every command file — the rule takes no exemption list. The same
  writer puts a supervised child's document on a pipe of its own, descriptor 3 (`publishToSupervisor`,
  called before the child can refuse anything), which only its supervisor reads. Whatever reaches the
  child's stdout (native code, a process it starts) is no part of the report: it goes where the
  child's stderr goes. That document is read with `readForwardedDocument` (parsed and validated; one that
  is not the verb's document is the child's death, not a forward) and ends through
  `endWithForwardedDocument`, on the code that document derives.
- **One registry.** `src/report-schemas.ts` `PUBLISHED_SHAPES` lists every published shape — report
  documents, external payloads, stdout and file artifacts, exported library result types, and the
  JSON Schemas describing adopter input — and `test/published-shapes.test.ts` asserts each claim
  both ways against the tree (writer calls, Commander leaves, schema files, barrel exports). A verb's
  `<VERB>_REPORT_SCHEMA` lives in a sibling `*-schema.ts`, because the registry imports it and the
  verb imports the writer that imports the registry.
- **The union envelope.** A report is `Report<T>` from `@vibe-agent-toolkit/schema`: `status`
  (`ok` | `findings` | `error`), a REQUIRED `examined`, `findings`, `summary`, `gate`, `data`, and on
  `error` an `error: { code, message }` whose `code` is a registered refusal. The writer validates the
  document against the entry's schema before a byte leaves, and adds the one `RESOURCE_CHECK_BROKEN`
  refusal when `examined` is zero, named with the entry's declared unit.
- **`gate` is in the document.** `gate.strict` records whether warnings fail the run, so the exit
  code is derived from the published document alone.
- **The exit table.** `exitCodeForReport(document)`: `2` when `status` is `error`; `1` for an
  error-severity finding, or a warning under `gate.strict`; `0` otherwise. `endWithReport(verb,
  report, format)` writes and exits on that; `endWithRefusal(verb, code, error, format, gate,
  finished)` publishes the error branch with whatever finished (`NOTHING_FINISHED` spelled out) and
  exits 2. `refusalCodeOf(error)` picks the code: a `CommandRefusalError`'s own (`USAGE_INVALID` for the
  invocation's mistake), a library error's by its `code`, and `INTERNAL_ERROR` only for what nothing
  anticipated.
- **The orchestrators.** `vat build`, `vat validate` and `vat verify` publish ONE report
  (`orchestrator` in the registry, `schemas/orchestrator.json`). Each phase function
  (`run…Phase`) returns `{ report }` — its own command's report BEFORE the writer's run-integrity
  pass, or `refusalReport(code, error, gate, finished)` on a refusal — and the command lane is
  `endWithReport(verb, (await run()).report, format)`. `orchestratorReport` (`commands/phase-utils.ts`)
  folds the phases: findings flat with `location` unchanged, `examined` the sum, and
  `data.phases[]` one `{ name, status, examined, summary, error?, data }` per phase. The
  orchestrator's schema holds a phase's `data` as `unknown`; what keeps it honest is that every
  `Phase` names the schema its report is held to (`schema`, required) and `runPhase` parses the
  report with it before the fold — a delegated phase names its verb's registered
  `<VERB>_REPORT_SCHEMA`, an in-process one `DATALESS_PHASE_REPORT_SCHEMA` or
  `PACKAGED_CONTENT_REPORT_SCHEMA`, and a report its schema rejects is that phase's
  `INTERNAL_ERROR`. Run integrity
  is applied PER PHASE (`phaseVerdict`), with the very declaration the phase's verb gives its
  writer when it runs alone (`Phase.examined`, required): a configured phase that examined nothing
  is that phase's `RESOURCE_CHECK_BROKEN`, so an orchestrated phase and its verb cannot disagree —
  judged on the sum alone, a `skills.include` matching nothing beside a healthy `resources:`
  surface was `status: ok`, exit 0. A project lacking a phase's config does not select that phase
  at all; a phase for which zero IS an answer declares `{ zeroIsAnAnswer: <reason> }` in place of
  the declaration. One such answer is decided from the project: a `skills` phase whose pool is
  empty in a project that ships plugin-local skills (`skillsPhaseExamined` — the `skills:` block is
  required for their config, so its include legitimately matches nothing). The writer still judges the sum, for a run in which no phase ran. A phase that
  did not finish makes the run `error` /
  `RUN_INCOMPLETE` with the finished phases still in `data.phases`; a refusal of the run itself (a
  path argument, the retired `--only`, no project root) is the error branch with every phase that
  already finished. There is no second status vocabulary.
- **Formats.** `yaml` and `json` render the document; `text` renders one
  `location:line:column: severity: message [code]` line per finding and a status line with the
  counts and the denominator — or the entry's own `renderText` when its human rendering is a
  published contract of its own.
- **Documented examples are held to the schema.** A fenced block tagged `yaml vat-report=<verb>`
  (or `json`; `<verb>` as typed after `vat`) in any tracked `.md` outside `CHANGELOG.md` and
  `.changes/` must validate against that verb's registered schema, and every `report` entry needs
  at least one (`tagged-report-examples.integration.test.ts`). Produce an example by running the
  built CLI and trimming it; never write one by hand.

## Testing Patterns

### System Tests

Create system tests in `test/system/` for end-to-end CLI testing:

```typescript
describe('MyCommand (system test)', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = createTestTempDir('vat-mycommand-test-');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should handle basic usage', () => {
    const { result, parsed } = executeCommandAndParse(binPath, projectDir);

    expect(result.status).toBe(0);
    expect(parsed.status).toBe('ok');
  });

  it('should handle errors correctly', () => {
    // Test error scenarios with exit code 1 or 2
  });
});
```

Help-text test patterns (verifying `--help` output) are covered by
[`.claude/rules/cli-help-text.md`](../../.claude/rules/cli-help-text.md), which fires whenever
you touch a command file.

## References

- [vibe-validate CLI](https://github.com/jdutton/vibe-validate) - Pattern source
- [Commander.js](https://github.com/tj/commander.js) - CLI framework
- [Package Architecture](./README.md) - Overall package structure
