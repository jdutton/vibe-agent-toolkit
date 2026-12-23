# Custom ESLint Rules - Agentic Code Safety Pattern

## Overview

**Critical for AI-Heavy Development**: When working with agentic code (Claude, Cursor, Copilot), AI can easily reintroduce unsafe patterns that were previously fixed. Custom ESLint rules provide automatic guardrails that catch these issues during development.

## The Pattern: Identify → Create Rule → Never Repeat

**When you identify a dangerous pattern that was fixed:**
1. **Document why it's dangerous** (security, cross-platform, performance)
2. **Create a custom ESLint rule** in `packages/utils/eslint/rules/`
3. **The pattern can never be reintroduced** - ESLint catches it automatically

This is "good overkill" - prevents technical debt from accumulating through AI-assisted development.

## Where the rules live

Source: `packages/utils/eslint/rules/`. They **ship** on the
[`@vibe-agent-toolkit/utils/eslint`](../packages/utils/eslint/README.md) subpath — this repo
consumes them by that same public specifier, like any other adopter (root `eslint.config.js` imports
it), so a change here is a change to a public API. That README is the adopter-facing view — what
each rule bans, the remedy, and the reasoning behind every rule that is not in `recommended`; this
doc is the contributor view.

They live inside `utils` rather than in a plugin package of their own because an ESLint plugin is
*data*: every rule module exports a plain object and none of them `require('eslint')`. So the pack
adds nothing to the twelve runtime subpaths, `eslint` can be an **optional** peer dependency, and
the rules can never be installed at a different version from the helpers whose signatures they name.
Anything you add here inherits that contract — `test/eslint/subpath-purity.test.ts` fails the build
on the first `require()` of anything outside `eslint/` from a rule module. (The entry point
`index.cjs` is the one exception: it reads `node:fs` and `node:path` to list the directory, and the
same test pins that to exactly those two builtins.)

Two things follow from being published:

- **No rule may bake in a repo-specific exemption path.** `packages/utils/src/io/fs/path-io.ts` is a
  fact about *this* repo; as a default it would be a silent hole at that path in every other one.
  Exemptions are a rule **option** (`{ exemptFiles: [...] }`), and this repo passes its own in
  `eslint.config.js`.
- **The plugin is registered under the `local` namespace here**, not the conventional
  `@vibe-agent-toolkit` one, because every `eslint-disable-next-line local/…` directive in the tree
  is keyed on it — renaming turns each one into a no-op suppression while the tree still lints
  clean. Adopters get `@vibe-agent-toolkit/…` from `configs.recommended`. Flat config lets the
  namespace be any key, so it is a local alias, not part of the published contract. ESLint 9
  defaults `reportUnusedDisableDirectives` to `warn` and this repo lints with `--max-warnings=0`,
  so if the alias ever stops resolving, every such directive surfaces as dead and fails CI rather
  than passing silently. That pair of settings is the mechanism; there is deliberately no count of
  directives written here — the last three counts this paragraph carried were all wrong within
  weeks. `packages/utils/test/eslint/directive-ratchet.test.ts` holds the per-rule ceiling instead.

## The manifest is the directory

There is no list of rules to register in. `index.cjs` lists `eslint/rules/*.cjs` and registers
every module that exports a `meta` object, keyed by its basename; factories and helpers
(`eslint-rule-factory.cjs`, `no-command-direct-factory.cjs`, `exempt-path-matcher.cjs`,
`safe-import.cjs`, `dead-import.cjs`) export no `meta` and are skipped. Each rule declares its own
place in `configs.recommended` and its own row in the table below through `meta.docs`:

| `meta.docs` field | Required | Meaning |
|---|---|---|
| `description` | yes | One sentence; what the rule reports |
| `recommended` | yes | `true` to ride in `configs.recommended` |
| `recommendedSeverity` | when `recommended` | `'error'` or `'warn'` — the severity `recommended` assigns |
| `category` | no | Section of the table (`Path handling`, `Filesystem and process`, …); unknown categories sort last |
| `bans` / `useInstead` / `subpath` | no | The table's columns; `bans` falls back to `description` |

A rule that is not recommended states why in a comment beside its `recommended: false` — that
comment is the durable record, and the README's "What `recommended` deliberately leaves out"
summarises it.

## Current Rules

Generated from `meta.docs` by `bun run generate:claude-md` (the `eslint-rules` block);
`validate-structure` fails when the committed table drifts from the rules. Edit the rule, then
regenerate — never the table.

The table lives in one place — [`packages/utils/eslint/README.md`](../packages/utils/eslint/README.md#rules),
the file that ships with the pack.

## Rules this repo turns on beyond `recommended`

Most are listed with their exempt files in `eslint.config.js`. These need more than that list says:

- **`no-spread-push`**, over product source: `target.push(...items)` is an argument list, which
  overflows the call stack past roughly 125,000 items. A gitignored 200,000-file `.venv` walk did
  exactly that in the projection crawl, and three agent-skills walks had the same shape. Every
  append goes through `appendAll(target, items)` from `@vibe-agent-toolkit/utils`; a spread into an
  array literal (`appendAll(lines, ['header', ...rows])`) is not an argument list and is allowed.
- **`io-shape`**, over the `src/` of every published package except `packages/utils/src/io/`: the
  purpose given to an `outside.*` operation or to `utils/net`'s `fetch`, and the module name given to `import()`, `require()` or
  `import.meta.resolve()`, is a string literal written in the call, so that a search of the source
  finds it. The repo-wide I/O checks also fail on a purpose or a module name they cannot read; this
  rule says so in the editor. Either operation handed on as a value is reported too, which
  only this rule does. It does not follow a copy of the namespace (`const o = outside`). The io modules are left out because they thread a purpose and load
  a computed path by design; everything else goes through them (`dynamicImportPath(path)`).
- **`content-key-opaque`**, type-aware, over every package's `.ts`/`.cts`, `src` and `test` alike:
  a `ContentKey` (`string & { readonly __brand: 'ContentKey' }`) is opaque outside the files that
  own its format. It reports a type assertion to the brand, or to an array, record, object or
  container of keys, from values not already keys; an `as never`/`as any` cast where the checker's
  contextual type expects a key (or values holding keys one level in); a user-written type guard or
  assertion function naming a key (`x is ContentKey`); any member access, index, spread, destructure
  or iteration of a key, and a key handed to a `RegExp`'s `test`/`exec` (each reads into the text);
  and `compareCodeUnits`/`localeCompare` on a key. The brand is found by the type checker, never by
  the type's name. Two keys are equal exactly when their text is, so `===` between keys is the
  contract; a bare `.sort()` and `<`/`>` are allowed: key order is text order. Its `allowFiles` list,
  `CONTENT_KEY_OPAQUE_ALLOW` in `eslint.config.js` (the parser, `resources/src/content-key.ts`, and
  its own suite, which pins the key's spelling), is
  held both ways by `dev-tools/test/integration/content-key-opaque-ratchet.integration.test.ts`.
  It refuses to run without a program rather than report nothing.
- **`registry-iteration`**, over every file, `src` and `test` alike: the relation registries
  (`PROJECTION_TABLES`, `ROW_SET_TABLES`, `DERIVED_TABLES`) are enumerated only through their
  accessors, `storedRelationSpecs()`, `queryableRelationSpecs()` and `allDerivedSpecs()` (filtered
  by each spec's `kind`), so a relation a registry adds reaches every reader at once. It reports
  `Object.values`/`keys`/`entries`/`getOwnPropertyNames(X)`, `Reflect.ownKeys(X)` and
  `for (… in X)` where `X` resolves to a registry: by its own name, a renamed import, a namespace
  import's member, a `const` alias, or through a cast. Named access (`PROJECTION_TABLES.blobs`,
  `PROJECTION_TABLES[key]`) is not enumeration. Its `allowFiles` list, `REGISTRY_ITERATION_ALLOW`
  in `eslint.config.js` (the registry module that implements the accessors), is held both ways by
  `dev-tools/test/eslint-allowlist-ratchets.test.ts`.

A type-aware rule's RuleTester suite uses `test/eslint/typed-rule-tester.ts` (`expectTypedRulePasses`),
which types each case through the project service against `test/eslint/fixtures/typed-program/`;
a typed allowlist registers in `dev-tools/test/integration/typed-list-ratchet.ts`
(`typedFilesWithoutFinding`) rather than the syntactic `eslint-allowlist-ratchets.test.ts`.

## Creating New Rules

When you identify a dangerous pattern (security, platform-specific, error-prone):

### 1. Write the failing RuleTester suite first

`packages/utils/test/eslint/rules/<rule-name>.test.ts`, one file per rule, using the shared
harness:

```ts
import { describe, it } from 'vitest';

import { expectRulePasses, RULE_TESTER_CASES, type RuleCases } from '../rule-tester.js';

const CASES: RuleCases = {
  valid: [/* the shapes the rule must let through — these are where a heuristic earns its keep */],
  invalid: [/* the shapes that shipped, each with `errors: [{ messageId }]` and, if fixable, `output` */],
};

describe('no-fs-unlinkSync', () => {
  it(RULE_TESTER_CASES, () => { expectRulePasses('no-fs-unlinkSync', CASES); });
});
```

The harness parses every case with the TypeScript parser, so TS syntax needs no per-case
`languageOptions`. Include at least one **decoy** for any rule taking `exemptFiles`: a file whose
basename matches an exempt path but whose directory does not. That leg is what proves the exemption
is anchored. Fixable rules also get a row in `test/eslint/autofix-fixpoint.test.ts`'s
`MULTI_SITE_REWRITES` — the suite fails until they do, because it derives the expected set from
`meta.fixable`.

### 2. Create the rule file

In `packages/utils/eslint/rules/`. For "ban function X from module Y, suggest Z, fix the import",
use the factory:

```javascript
// no-fs-unlinkSync.cjs
const factory = require('./eslint-rule-factory.cjs');
const { SAFE_IO_MODULE } = require('./safe-import.cjs');

module.exports = factory({
  unsafeFn: 'unlinkSync',
  unsafeModule: 'node:fs',
  safeFn: 'safeUnlinkSync',
  safeModule: SAFE_IO_MODULE,  // from './safe-import.cjs' — the NARROW subpath
  message: 'Use safeUnlinkSync() from {{safeModule}} for better error handling and cross-platform compatibility',
  docs: {
    category: 'Filesystem and process',
    bans: '`fs.unlinkSync()`',
    useInstead: '`safeUnlinkSync()`',
    subpath: '/io',
    recommended: true,
    recommendedSeverity: 'error',
  },
  // NOTE: `safeModule` is where the autofix WRITES the import, so it must name
  // the subpath that actually exports `safeFn` — never the `.` barrel. Take it
  // from `safe-import.cjs` rather than spelling the string here: the rules and
  // the README table drifted apart once already, and the autofix rewrote code
  // away from the very subpaths the release existed to introduce.
  // NOTE: do NOT pass `exemptFiles` here. The factory supports it as a fallback,
  // but a shipped rule must not name a repo-specific implementation path — the
  // package is published, and that default becomes a hole in every consumer's
  // tree. The consuming config declares its own (see step 4).
});
```

A hand-written rule exports the same shape directly (`meta.type`, `meta.docs` as above,
`meta.messages`, `meta.schema`, `create`). `no-raw-node-path.cjs` is the worked example of a rule
driven by an option table.

**Never exempt with `filename.includes(...)`.** All three exemption shapes live in
`packages/utils/eslint/rules/exempt-path-matcher.cjs` — reuse them:

| Question the rule is asking | Helper | Substring bug it replaces |
|---|---|---|
| "Is this THAT file?" | `createExemptPathMatcher(['packages/utils/src/io/fs/path-io.ts'])` | `includes('path-utils.ts')` also exempted `tools/hooks/path-utils.ts` |
| "Is this file INSIDE that package?" | `createExemptDirectoryMatcher(['packages/git/'])` | `includes('packages/git/')` also exempted `vendor/copy-packages/git/` |
| "Is this a test file?" | `isTestFile(filename)` | `includes('.test.ts')` also exempted `x.test.ts.bak` and `tsconfig.test.json` |

All three normalize to forward slashes first, so they behave identically on Windows.

### 3. Regenerate the docs table

```bash
bun run generate:claude-md
```

That rewrites the `eslint-rules` block in `packages/utils/eslint/README.md`. Nothing to
register: `index.cjs` found the file the moment it existed, and `configs.recommended` read its
`meta.docs`. If the rule is not recommended, say why in a comment beside `recommended: false`.

### 4. Enable in `eslint.config.js`, naming this repo's exempt files

```javascript
rules: {
  'local/no-child-process-execSync': ['error', { exemptFiles: ['packages/utils/src/io/process/safe-exec.ts'] }],
  'local/no-fs-unlinkSync': ['error', { exemptFiles: ['packages/dev-tools/src/common.ts'] }], // New rule
}
```

Exempt paths are ALWAYS repo-relative, never a bare basename: they are anchored at a path-segment
boundary (`exempt-path-matcher.cjs`), so a same-named file in another directory is still linted. A
bare `'common.ts'` used to be a substring match, which silently exempted every path merely
CONTAINING it.

A rule that cannot be green on the whole tree today lands as a **ratchet**: enable it with an
explicit allowlist of today's offending files (a reason beside each, or one reason in the list's
comment when every entry shares it), so a listed file that becomes clean fails until delisted and
an unlisted new site fails at once. The list may only shrink.
Register the list in `packages/dev-tools/test/eslint-allowlist-ratchets.test.ts`, which lints each
listed file with the exemption lifted and requires the entries to be sorted source files —
`no-existssync` (`NO_EXISTSSYNC_RATCHET`, the product files still asking `existsSync` instead of
`pathPresent`) and `no-io-in-unit-tier` are the shape. A permanent allowlist registers the same way:
`no-link-following-fs` (`LINK_FOLLOWING_FS_CALLS`) lists the one guarded module,
`utils/src/io/fs/link-following.ts`, and the files whose every link-following call acts on the operator's
own path, each with its reason — never a ratchet of offenders, and asserted both ways all the same.
A file-level exemption cannot see a new call in a file already listed, so this list pins the EXACT
number of calls the rule flags in each file, and the ratchet test fails on one more or one fewer.
When it reaches zero, delete the mechanism, not just the entries: the rule's schema then refuses
the option, as `no-literal-process-exit` (`allow`, `derived.legacy`) and `no-stdout-outside-writer`
(`allowFiles`) do.

## Why This Matters for Agentic Development

Without custom rules:
- ❌ AI reintroduces `execSync()` → security vulnerability
- ❌ AI uses `os.tmpdir()` → Windows path issues
- ❌ Manual code review catches it → time wasted, issue deployed

With custom rules:
- ✅ AI writes code → ESLint catches violation immediately
- ✅ Auto-fix available → AI or dev applies fix instantly
- ✅ Pattern enforced forever → never have to think about it again

**Best Practice**: Every time you fix a dangerous pattern, ask yourself: "Should this be a custom ESLint rule?" If yes, create it immediately.
