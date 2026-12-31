import { keyedRecord, numberOrInfinity, ValidationConfigSchema, wholeNumber } from '@vibe-agent-toolkit/schema';
import { AdopterNameSchema } from '@vibe-agent-toolkit/schema/module-parameters';
import { globMagicRemainder, hasParentTraversalSegment, isAbsoluteAnyPlatform, isSingleFsSegment } from '@vibe-agent-toolkit/utils';
import { NON_BARE_SPECIFIER_RE, NON_ABSOLUTE_ANY_PLATFORM_RE } from '@vibe-agent-toolkit/utils/io';
import { z } from 'zod';

import {
  isArdBaseUrl,
  isArdBindableIdentity,
  isArdNameSegment,
  isArdPublisherDomain,
} from '../ard/entry-schema.js';
import { searchParameterIssues, TEXT_SEARCH } from '../modules/text-search.js';
import { NOT_ADMITTED_CODE_LIST } from '../not-admitted.js';
import { reduceLoop } from '../projection/adopter-reach.js';
import { BUILTIN_CHECK_NAMES } from '../projection/builtin-check-names.js';
import { composeWithCtes } from '../projection/check-ctes.js';
import { DEFAULT_DATA_ROUTE_GLOBS } from '../projection/data-default-routes.js';

import { LinkAuthConfigSchema } from './link-auth.js';
import { ReferenceSyntacticFormSchema } from './projection-blobs.js';
import { JsonValueSchema } from './projection-shared.js';
import { DEFAULT_TSCONFIG_COMPILERS } from './projection-tsconfig.js';
import { ZoneKindSchema } from './projection-zones.js';

/**
 * Official semver regex from https://semver.org/ (anchored).
 *
 * Used as the JSON-Schema-friendly source of truth for plugin version
 * validation. A `.refine()` over `semver.valid()` would not survive
 * `toJsonSchema` export — external consumers validating against the
 * exported JSON Schema would silently accept invalid versions. A `.regex()`
 * round-trips into JSON Schema as `pattern`, preserving the constraint.
 */
// eslint-disable-next-line security/detect-unsafe-regex, sonarjs/regex-complexity -- Official semver regex from https://semver.org/; not user-controlled input.
const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// Re-export for downstream consumers (unicorn/prefer-export-from satisfied by the import above)
export { ValidationConfigSchema } from '@vibe-agent-toolkit/schema';

/**
 * Validation mode for frontmatter schema validation.
 *
 * - `strict`: Enforce schema exactly (respect additionalProperties: false)
 * - `permissive`: Allow extra fields (ignore additionalProperties: false)
 */
export const ValidationModeSchema = z.enum(['strict', 'permissive'])
  .describe('Validation mode for collection schema validation');

export type ValidationMode = z.infer<typeof ValidationModeSchema>;

/**
 * External URL validation configuration.
 *
 * Controls how external URLs are validated:
 * - enabled: Whether to check external URLs
 * - timeout: Request timeout in milliseconds (default: 15000)
 * - retryOn429: Whether to retry on rate limit (default: true)
 * - ignorePatterns: Regex patterns for URLs to skip (e.g., '^https://localhost')
 */
export const ExternalUrlValidationSchema = z.strictObject({
  enabled: z.boolean().optional()
    .describe('Whether to validate external URLs (default: false)'),
  timeout: wholeNumber().positive().optional()
    .describe('Request timeout in milliseconds (default: 15000)'),
  retryOn429: z.boolean().optional()
    .describe('Whether to retry on rate limit (429) (default: true)'),
  ignorePatterns: z.array(z.string()).optional()
    .describe('Regex patterns for URLs to skip validation (e.g., "^https://localhost")'),
}).describe('External URL validation configuration');

export type ExternalUrlValidation = z.infer<typeof ExternalUrlValidationSchema>;

/**
 * Validation configuration for a collection.
 */
export const CollectionValidationSchema = z.strictObject({
  frontmatterSchema: z.string().optional()
    .describe('Path to JSON Schema file for frontmatter validation (relative to config file or package reference like @vibe-agent-toolkit/agent-skills/schemas/skill-frontmatter.json). Cross-file $refs resolve relative to the file holding them, then as an npm package path; VAT never fetches a remote $ref.'),
  dataSchema: z.string().optional()
    .describe("Path to a JSON Schema every data file this collection claims must match: each JSON, JSONC, YAML or JSONL file inside the project its include globs match (every document of a YAML stream, and every record of a JSON Lines file, a .jsonl or .ndjson, at its own line; an empty YAML or JSON Lines file is one null document, while an empty .json or .jsonc file does not parse). A claimed .npmrc or .yarnrc.yml file, or a credentials file, is always reported DATA_SCHEMA_UNVALIDATED, never checked. Claimed files are discovered even when resources.include does not list them; resources.exclude still applies. A collection declaring dataSchema holds a data file exactly when it claims it. Resolved like frontmatterSchema, cross-file $refs included."),
  mode: ValidationModeSchema.optional()
    .describe("Validation mode for this collection's frontmatter and data schemas (default: permissive)"),
  strictSchema: z.boolean().optional()
    .describe('Compile this collection\'s schemas with Ajv\'s strictSchema option, so an unknown keyword or format is a schema error (default: false)'),
  checkUrlLinks: z.boolean().optional()
    .describe('Whether to validate external URL links (default: false)'),
  checkGitIgnored: z.boolean().optional()
    .describe('Whether to check if non-ignored files link to git-ignored files (default: true)'),
  checkFrontmatterLinks: z.boolean().optional()
    .describe('Whether to validate frontmatter values at JSON Schema positions with a URI-family format (default: true). Set to false to disable for this collection.'),
  externalUrls: ExternalUrlValidationSchema.optional()
    .describe('External URL validation configuration'),
}).describe('Validation configuration for a collection');

export type CollectionValidation = z.infer<typeof CollectionValidationSchema>;

/**
 * Configuration for a named collection of resources.
 *
 * Collections define include/exclude patterns, validation rules, and — through
 * {@link CollectionConfigSchema.shape.mimeType} — what the files they match
 * ARE. A file can belong to multiple collections.
 *
 * ## The conflict rule, and why it is cheap
 *
 * Only a collection that **declares** a `mimeType` participates at all. One that
 * matches a file and declares nothing contributes nothing and can never
 * conflict, which is what keeps the rule from turning every overlapping
 * collection pair into a decision. Of the collections that do declare: one
 * distinct value (however many collections carry it) types the file; two or more
 * distinct values are a **config error**, collected per file and reported at the
 * end of the run rather than thrown on the first — a config authoring mistake
 * should read like a linter finding that names every offending file, not kill a
 * 9,000-file run on file 400 and hide the other six.
 *
 * Parsing one file with two parsers was considered and rejected: a blob has one
 * content key and one set of derived facts, so "both" is not a representable
 * answer.
 *
 * ## `mimeType` is ONE of three axes — do not enrich it to carry the other two
 *
 * "Make the mime type more specific than `text/markdown`" is a recurring
 * request, and the answer is no. Three different questions get collapsed into
 * it, and only the first is this field's:
 *
 * | Question | Answered by | Scope |
 * |---|---|---|
 * | What parser reads these bytes? | `mimeType` | per FILE, and it is in the content key |
 * | Is this frontmatter well-formed for its kind? | `validation.frontmatterSchema` | per FILE, at validation time |
 * | Is this data file well-formed for its kind? | `validation.dataSchema` | per FILE, at validation time |
 * | What KIND of resource is this to a discovery consumer? | a publish-time media type | per PUBLISHED UNIT |
 *
 * The third is the one people are reaching for, and it does not fit here
 * because **a published unit is not a file**. A skill is a directory —
 * `SKILL.md` plus its resources — published as one thing; an OKF bundle is a
 * directory with a root. A media type naming that unit (`application/ai-skill+md`)
 * would be the right value at the wrong granularity, and it cannot be carried by
 * an include glob either, since a glob never names a root.
 *
 * A list of mime types is likewise not the answer — see the paragraph above.
 * Widening this field to a list would also invert the conflict rule, which
 * exists precisely to keep the value single so a config mistake is caught.
 *
 * So: this field means exactly one thing, "which parser runs", forever. Kind
 * belongs wherever the publishable unit is declared. See
 * `docs/concepts/knowledge-interop-formats.md`.
 */
export const CollectionConfigSchema = z.strictObject({
  include: z.array(z.string()).min(1)
    .describe('Include patterns (paths or globs like docs/**/*.md)'),
  exclude: z.array(z.string()).optional()
    .describe('Exclude patterns (globs)'),
  // ⚠️ Deliberately unconstrained beyond "a non-empty string" — the vocabulary
  // is the AUTHOR'S, pinned by `project-config-flag.test.ts`. A corpus may
  // legitimately name its own type (`application/x-fraud-ingest`) to record what
  // its files are while running no document parser over them.
  //
  // 🚨 The cost of that openness, recorded because it is real and unfixed: a
  // TYPO is indistinguishable from a deliberate private type. `text/markdow`
  // validates, routes to no parser, and silently leaves unparsed exactly the
  // files the declaration was written to parse. Rejecting unknown types would
  // catch it but would also break the private-vocabulary case above, and no
  // structural test separates the two — `text/markdow` and
  // `application/x-fraud-ingest` are both "a string no table names". Recorded
  // here rather than papered over; deciding it needs a product call about
  // whether the vocabulary stays open, not a cleverer predicate.
  //
  // 🪤 Second sharp edge, pre-existing but NEWLY load-bearing: `include` is
  // matched against the file's ABSOLUTE path with a `**/` prefix, so a bare
  // `include: ['docs']` matches any file under any ANCESTOR named `docs` too.
  // Measured: a project at `/Users/j/docs/myproj` has `['docs']` match every
  // file in the whole tree, not just its own `docs/`. That was only a scoping
  // surprise before; now it decides which parser runs and lands in the content
  // key, so the same tree under a differently-named parent derives different
  // blob rows. Anchor the pattern (`docs/**`) when declaring a `mimeType`.
  mimeType: z.string().min(1).optional()
    .describe('MIME type every file this collection matches IS, overriding mime-type.ts\'s basename/extension tables — e.g. "text/markdown" for a corpus of prose files with an unhelpful extension. OPTIONAL, and omitting it is not the same as declaring a default: a collection that matches a file but declares nothing contributes nothing and can never conflict with another collection. Two collections that match one file and declare DIFFERENT values are a config error, reported per file and collected across the run. ⚠️ Declaring this makes the file\'s content key CONFIG-dependent: the parser kind is mixed into the key\'s digest preimage, so editing this value invalidates that file\'s cached parse facts automatically — which is the intended behaviour and needs no version constant.'),
  validation: CollectionValidationSchema.optional()
    .describe('Validation configuration for this collection'),
}).describe('Configuration for a named collection of resources');

export type CollectionConfig = z.infer<typeof CollectionConfigSchema>;

/**
 * One SQL assertion a project makes about its own projection.
 *
 * 🔑 **The statement selects the VIOLATIONS.** Zero rows is the pass. The
 * inverse spelling — select what must exist, assert non-empty — has a far worse
 * failure mode: a typo'd table, a renamed column or a `WHERE` that matches
 * nothing all return zero rows and read as success. Here they read as success
 * too, but success is what selecting nothing MEANS, so the two cannot be
 * confused into an assertion that silently stopped testing anything.
 *
 * See `projection/sql-checks.ts` for how rows become findings.
 */
/**
 * What a check's `examined` statement must return — the ONE statement of that contract. The
 * config description, the `allowEmpty` refusal, the runtime refusal's `reason.allowed` and the
 * CLI's help all quote it, so a change to the contract is a change to this line.
 */
export const EXAMINED_ALLOWED = 'exactly one row with one column holding a non-negative integer, as SELECT COUNT(*) returns';

const ResourceCheckObjectSchema = z.strictObject({
  description: z.string().min(1)
    .describe('What this check asserts, in the author\'s own words. REQUIRED: it becomes the finding\'s message, and a check whose intent is only inferable from its SQL is one nobody can review or act on.'),
  with: z.string().min(1).optional()
    .describe('CTE definitions, WITHOUT the WITH keyword, that VAT prepends to both `sql` and `examined`, so a population both statements range over is written once: `with: "pop AS (SELECT path FROM resources WHERE path LIKE \'skills/%\')"` lets `sql` select from `pop` and `examined` be `SELECT COUNT(*) FROM pop`. Each statement becomes `WITH <with>` followed by itself; a statement with its own leading WITH is merged, `WITH <with>, <its own CTEs> ...`, and the result is `WITH RECURSIVE` when either side is (`with` may begin with `RECURSIVE`). Composed once when the config is read: every rule `sql` and `examined` are held to applies to the composed statements, and a finding that quotes a statement quotes the composed one. Refused as a config error: text that begins with WITH, holds no definition, or holds anything but definitions (`name [(columns)] AS [NOT] [MATERIALIZED] (...)`, comma-separated); and a CTE name defined both here and in a statement\'s own WITH.'),
  sql: z.string().min(1)
    .describe('One read-only SQL statement selecting the VIOLATING rows — zero rows is a pass. It must BEGIN with `SELECT`, `WITH` or `VALUES`; the first significant token decides, and anything else — `ATTACH`, `PRAGMA`, `EXPLAIN`, any write — is refused before it reaches SQLite, because a statement the engine accepts without producing rows cannot be told apart from a check that passed. (`EXPLAIN` is refused even though it is side-effect free: it is a PREFIX, and admitting one would mean deciding safety by looking past the first token.) Each returned row becomes one finding; a selected `path` column anchors that finding to the file. Runs against the same projection `vat resources query` reads, under PRAGMA query_only. A second statement is refused — SQLite would compile only the first and discard the rest without error — but a COMMENT after the terminating semicolon is accepted (`... ;  -- see ADR-14`), which SQL written as a YAML block scalar ends with routinely.'),
  severity: z.enum(['error', 'warning', 'info'])
    .optional()
    .describe('How a violation is reported; a row whose `finding_severity` column holds `error`, `warning` or `info` overrides it for that row. Defaults to `error` — the safe direction, since a check whose author did not think about severity is still an assertion they wanted enforced. An adopter can override it per code through resources.validation.severity, including to `ignore`.'),
  examined: z.string().min(1).optional()
    .describe(`A second read-only SQL statement over the same projection that returns ONE count — ${EXAMINED_ALLOWED} — of what this check ranged over, e.g. \`SELECT COUNT(*) FROM resource_realizations WHERE path LIKE 'skills/%'\` for a check about skills. Any other result is RESOURCE_CHECK_BROKEN with a \`reason\` naming what came back. The violations statement cannot reveal its own denominator: zero violations over a thousand files and zero violations over nothing are the same answer. Declared, the count is published on the check's \`checks[]\` entry as \`examined\`, and a count of 0 is refused as RESOURCE_CHECK_EXAMINED_NOTHING (error, not overridable) unless \`allowEmpty: true\`. Held to every rule \`sql\` is (it must begin with SELECT, WITH or VALUES; one statement), timed and charged to this check, and a failure to run it is RESOURCE_CHECK_BROKEN.`),
  allowEmpty: z.literal(true).optional()
    .describe('Declare that an `examined` count of 0 is a legitimate answer for this check — a rule about a directory that may not exist yet. The run then passes over zero and publishes `examined: 0` beside `allowEmpty: true`, so the exemption is visible in every report. Only valid with `examined`: without one there is no count for it to excuse, and the config is refused. Only `true` is accepted: `allowEmpty: false` is refused — omit the key instead.'),
});

export const ResourceCheckSchema = ResourceCheckObjectSchema.transform((declared, context) => {
  // 🔑 Refused rather than ignored: `allowEmpty` alone reads as protection the
  // check does not have — nothing is counted, so nothing is ever refused, and
  // the line would sit in a config looking like a decision someone made.
  if (declared.allowEmpty === true && declared.examined === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['allowEmpty'],
      message: '`allowEmpty` only excuses an `examined` count of 0, and this check declares no `examined` statement.'
        + ` Either declare \`examined\` (a statement returning ${EXAMINED_ALLOWED}: the count of what the check`
        + ' ranges over) or remove `allowEmpty`.',
    });
  }
  return composedCheck(declared, context);
}).describe('A SQL assertion over the resource projection');

/**
 * A check with its `with:` composed into `sql` and `examined` (`projection/check-ctes.ts`), and the
 * key dropped: from here on the composed text is the only text, so no reader of a check can see a
 * statement without the definitions it runs with. A check without `with:` is returned unchanged,
 * which also makes the parse idempotent.
 *
 * @param declared - The check as written
 * @param context - Where a refusal is filed, at `with`
 * @returns The check every reader sees
 */
function composedCheck(
  declared: z.infer<typeof ResourceCheckObjectSchema>,
  context: z.RefinementCtx,
): Omit<z.infer<typeof ResourceCheckObjectSchema>, 'with'> {
  const { with: withCtes, ...check } = declared;
  if (withCtes === undefined) return check;
  const sql = composeWithCtes(withCtes, check.sql, 'sql');
  if (!sql.ok) {
    context.addIssue({ code: 'custom', path: ['with'], message: sql.message });
    return check;
  }
  if (check.examined === undefined) return { ...check, sql: sql.sql };
  const examined = composeWithCtes(withCtes, check.examined, 'examined');
  if (!examined.ok) {
    context.addIssue({ code: 'custom', path: ['with'], message: examined.message });
    return check;
  }
  return { ...check, sql: sql.sql, examined: examined.sql };
}

export type ResourceCheck = z.infer<typeof ResourceCheckSchema>;

/**
 * Which files the `data` instance (JSON, JSONC, JSON Lines, YAML and `.npmrc` rows, `data__*` relations) reads.
 *
 * Every pattern is anchored at the project root and matched against the root-relative,
 * forward-slash path. One variant per path, decided in this order by `dataRouteFor`
 * (`projection/router.ts`): `exclude` removes the path; else an `.npmrc` is `ini` (its one route:
 * nothing else is ever `ini`); else a `jsonc` glob makes it `jsonc`; else a default names its variant
 * (`DEFAULT_DATA_ROUTE_GLOBS`, `projection/data-default-routes.ts`); else an `include` glob routes it
 * by extension; else a collection declaring `validation.dataSchema` that claims it routes it by
 * extension the same way.
 * A credentials file a glob or a claim routes is then decided by the built-in credentials rule.
 * `**\/node_modules/**` is never routed.
 */
const DataExtractorConfigSchema = z.strictObject({
  include: z.array(z.string()).optional()
    .describe('Globs, anchored at the project root, of further files the data instance reads beyond its defaults. A matched path is routed by its extension (case-insensitive): `.json` as strict JSON, `.jsonc` as JSONC, `.yaml` and `.yml` as YAML 1.2, `.jsonl` and `.ndjson` as JSON Lines (one strict JSON document per non-blank line); a path with any other extension is not routed. This is how YAML beyond the `**/pnpm-workspace.yaml` default is read, e.g. `.github/workflows/*.yml`. A `jsonc` glob, an `exclude` glob and the defaults all decide before `include` does, and `include` before a collection `validation.dataSchema` claim, which routes a claimed file no glob routes by the same extensions. `include` never routes a file as `ini`: only `**/.npmrc` is. A glob that matches no `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file in the bound extent is the DATA_INCLUDE_GLOB_INERT warning, naming the glob; the files the block does route still answer. A file of a named credentials kind (`.env*`, `.netrc`, `.git-credentials` and the like, a closed list matched by file name; see DATA_CREDENTIAL_FILE_NOT_ROUTED) is never routed, whatever glob matches it, and is that warning; an `.npmrc` routes as `ini` and a `.yarnrc.yml` as `yarnrc`, each through a key allowlist.'),
  jsonc: z.array(z.string()).optional()
    .describe('Globs, anchored at the project root, of files read as JSONC (comments and trailing commas allowed) whatever their extension, e.g. `**/turbo.json` or `.vscode/*.json`. Beats the defaults (`**/package.json` is otherwise strict JSON, `**/pnpm-workspace.yaml` otherwise YAML) and `include`; loses only to `exclude`, and never applies to an `.npmrc`, which is always `ini`.'),
  exclude: z.array(z.string()).optional()
    .describe('Globs, anchored at the project root, of files the data instance never reads, defaults included. Beats every other rule. `**/node_modules/**` is always excluded and need not be listed.'),
  allowEmpty: z.literal(true).optional()
    .describe('Excuses two things: a declared `data` block that routes no file in the bound extent (otherwise a config error that refuses every data__* statement), and an `include` glob that matches no `.json`, `.jsonc`, `.yaml`, `.yml`, `.jsonl` or `.ndjson` file there while other files route (otherwise the DATA_INCLUDE_GLOB_INERT warning). One key covers both, so setting it for one also silences the other. Only `true` is accepted: `allowEmpty: false` is refused — omit the key instead.'),
}).describe('The data instance\'s routing: which JSON, JSONC, JSON Lines, YAML and `.npmrc` files become `data__*` rows, and as which variant');

/**
 * Which files the `ts` instance (TypeScript and JavaScript syntax rows, `ts__*` relations) reads.
 *
 * The extension decides the variant (`tsVariantOf`, `projection/router.ts`), so there is no
 * `include` and no per-glob variant override: one variant per path. `exclude` globs are anchored at
 * the project root and matched against the root-relative, forward-slash path.
 */
const TsExtractorConfigSchema = z.strictObject({
  exclude: z.array(z.string()).optional()
    .describe('Globs, anchored at the project root, of files the ts instance never reads, e.g. `**/test/fixtures/invalid/**`. Beats every routed extension and variant. `**/node_modules/**` is always excluded and need not be listed.'),
  allowEmpty: z.literal(true).optional()
    .describe('Excuses a declared `ts` block that routes no file in the bound extent (otherwise a config error that refuses every statement naming a ts__* relation or ts_imports). Only `true` is accepted: `allowEmpty: false` is refused — omit the key instead.'),
}).describe('The ts instance\'s routing: which git-content files become `ts__*` rows. Routed by extension, case-sensitively: `.ts`, `.mts`, `.cts` as `ts`; declaration files as `dts` (a name ending in `.d.ts`, `.d.mts` or `.d.cts`, or ending in `.ts` with a base name containing `.d.`, as TypeScript\'s `isDeclarationFileName` decides, so `a.d.json.ts` is `dts`); `.tsx` as `tsx`; `.js`, `.jsx`, `.mjs`, `.cjs` as `js`. Git content only: a gitignored file is never routed, on any crawl lane.');

/** The default data routes as the description writes them: each route's globs, quoted, and its variant. */
const DEFAULT_ROUTES_PROSE = DEFAULT_DATA_ROUTE_GLOBS
  .map(({ globs, variant }) => [globs.map((glob) => '`' + glob + '`').join(', '), 'as', variant].join(' '))
  .join('; ');

/**
 * Structured-row extractors. Strict: a misspelled or not-yet-built extractor is refused rather than
 * stripped, so a block that reads as a declaration always is one.
 */
const ExtractorsConfigSchema = z.strictObject({
  data: DataExtractorConfigSchema.optional()
    .describe(`The data instance (JSON, JSONC, JSON Lines, YAML, \`.npmrc\`). Absent: the defaults (${DEFAULT_ROUTES_PROSE}; \`**/.npmrc\` as ini) still route, and the instance is not declared, so examining nothing is not an error. Present, even empty: declared.`),
  ts: TsExtractorConfigSchema.optional()
    .describe('The ts instance (TypeScript and JavaScript syntax). Absent: every git-content file with a routed extension outside `**/node_modules/**` still routes, and the instance is not declared, so examining nothing is not an error. Present, even empty: declared.'),
}).describe('Structured-row extractors over the projection\'s files');

/**
 * Why a declared tsconfig entry must be a path: a package name resolves through what is installed,
 * so the configs a run demands would change with install state (`resolveAssetReference` silently
 * falls back to a path for an unscoped name Node cannot find).
 */
const DECLARED_TSCONFIG_RELATIVE_ONLY = 'a `resources.typescript.configs` entry is a path relative to this config file (`./...`, `../...` or a file name) written with `/`, never absolute, a package name or written with a backslash: the config is committed, so an absolute path holds on one machine only, a package name would make the demanded configs depend on what is installed, and a backslash separates only on Windows';

/**
 * No backslash anywhere: a separator on Windows only, so the entry would name another file on POSIX.
 * With `NON_ABSOLUTE_ANY_PLATFORM_RE` and {@link NON_BARE_SPECIFIER_RE} (the predicate
 * `resolveAssetReference` itself uses), the three parts of the one `resources.typescript.configs`
 * rule, under one message. No flags, so each JSON Schema `pattern` means the same.
 */
const NO_BACKSLASH_RE = /^[^\\]*$/;

/**
 * TypeScript module-resolution inputs: which commands in a script are read as the compiler, and the
 * configs demanded beside the ones the scripts compile.
 */
const TypeScriptConfigSchema = z.strictObject({
  compilers: z.array(z.string().min(1)).optional()
    .describe(`Command names (basenames) a \`package.json\` script segment is read as invoking the TypeScript compiler, for \`tsconfig_invocations\`. Default: ${DEFAULT_TSCONFIG_COMPILERS.map((name) => '`' + name + '`').join(', ')}. A list replaces the default.`),
  configs: z.array(z.string().min(1).regex(NON_ABSOLUTE_ANY_PLATFORM_RE, DECLARED_TSCONFIG_RELATIVE_ONLY).regex(NON_BARE_SPECIFIER_RE, DECLARED_TSCONFIG_RELATIVE_ONLY).regex(NO_BACKSLASH_RE, DECLARED_TSCONFIG_RELATIVE_ONLY)).optional()
    .describe('tsconfig files the `tsconfig_*` relations parse beside the ones the `package.json` scripts compile (a build config no script names), each relative to this config file\'s directory and written with `/` (`./...`, `../...` or a file name); an absolute path (POSIX, Windows drive or UNC) is refused because the config is committed, a package name because the demanded configs would then depend on what is installed, and a backslash because it separates only on Windows. An entry is read as a `tsc -p` argument is: one ending in `.json` or naming a git-content file is that file, anything else a directory holding `tsconfig.json` (so `.` is `./tsconfig.json`). Only the analysis root and this file\'s directory are compared by real path; the rest of the entry is kept as written, so a committed link is read by its own name, a case-only misspelling names no git content on any volume, and an entry through a `node_modules` link is under `node_modules`. Each joins level 0 of the walk of the analysis root that holds it, after the invoked configs, once, in this order, with its `references` closure. One under no analysis root refuses the family `TSCONFIG_DECLARED_OUTSIDE_ROOT`; one that is not git content (absent, gitignored, under `node_modules`) refuses it `TSCONFIG_DECLARED_MISSING`. A name the default `**/tsconfig*.json` route misses needs a `resources.extractors.data.jsonc` glob. Read only by a run that names a `tsconfig_*` or resolved import graph relation.'),
}).describe('TypeScript module-resolution inputs');

/** Why a map's or a reduce's module must be a path: it is git content of this repository, which an installed package never is. */
const MODULE_RELATIVE_ONLY = 'a `module` is a path relative to this config file (`./...`, `../...` or a file name) written with `/`, never absolute, a package name or written with a backslash';
const ONE_BUILTIN_MODULE = `the one module VAT ships is \`${TEXT_SEARCH}\`; any other is a path relative to this config file`;
const ModuleSchema = z.string().min(1).regex(NON_ABSOLUTE_ANY_PLATFORM_RE, MODULE_RELATIVE_ONLY).regex(NON_BARE_SPECIFIER_RE, MODULE_RELATIVE_ONLY).regex(NO_BACKSLASH_RE, MODULE_RELATIVE_ONLY);
const OF_THE_REPOSITORY = 'relative to this config file\'s directory. It and all it imports are git content of this repository, reached through no symbolic link, and no credentials file.';

/**
 * A glob of a map. The matcher takes a leading `!` for every path but those, and a list's globs are joined by "or", so one
 * such glob would choose nearly the whole repository. `!(a|b)` is no negation: it stands for a part of a name.
 */
const MapGlobSchema = z.string().min(1).regex(/^(?!(?:\.\/)?!(?!\()|(?:\.\/)?!\(\?[!:<=])/, 'a glob that starts with `!` matches every file but the ones it names; name the files to leave out in `exclude`, without the `!`');

const OWN_PARAMETER_WANTED = 'give text, a number, true or false, null, or a list of those';
/** What a parameter may be, for one that is none of it. */
const PARAMETER_WANTED = `${OWN_PARAMETER_WANTED}. \`patterns\` of \`${TEXT_SEARCH}\` is an object: \`patterns: { <name>: { match: '<regular expression>' } }\``;

const scalarParameter = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const PARAMETER_OF_A_MODULE = 'A value for each parameter the module declares: a scalar or a list of them.';

/** One map of the project. `config-issues.ts` refuses the run over a key none of these is. */
const MapConfigSchema = z.strictObject({
  module: ModuleSchema.regex(/^(?!vat:(?!text-search$))/, ONE_BUILTIN_MODULE)
    .describe(`\`vat:text-search\`, VAT's own search for the patterns in \`parameters\`, or the TypeScript or JavaScript file whose default export is a \`defineMap({...})\`, ${OF_THE_REPOSITORY}`),
  include: z.array(MapGlobSchema).min(1)
    .describe('Globs, anchored at the project root, of the files this map gets; none may start with `!`. Only git content outside `**/node_modules/**` is ever one. A map that no file reaches breaks every check and query that reaches it; one glob that matches nothing while others match is the MAP_GLOB_INERT warning, and one whose files are all of kinds the module does not take is the MAP_GLOB_KIND_MISMATCH warning.'),
  exclude: z.array(MapGlobSchema).optional()
    .describe('Globs, anchored at the project root, of files this map never gets, which other maps still may. For a file no map may get, use `resources.unmapped`.'),
  parameters: keyedRecord(AdopterNameSchema, z.union([scalarParameter, z.array(scalarParameter), keyedRecord(z.string(), z.unknown())], PARAMETER_WANTED)).optional()
    .describe(PARAMETER_OF_A_MODULE + ' `vat:text-search` takes `patterns`, an object of one or more patterns by name, each the table `<map>__<pattern>` with a row, `line` and `column`, for every match: `match`, a JavaScript regular expression; `flags`, any of `i`, `m`, `s` and `u`; and `binary: true` to search binary files too.'),
  allowEmpty: z.literal(true).optional()
    .describe('This map may get no file. Only `true` is accepted: omit the key instead of writing `false`.'),
}).superRefine((map, context) => {
  if (map.module === TEXT_SEARCH) {
    for (const issue of searchParameterIssues(map.parameters ?? {})) context.addIssue({ ...issue, path: ['parameters', ...issue.path] });
    return;
  }
  for (const [name, value] of Object.entries(map.parameters ?? {})) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) context.addIssue({ code: 'custom', path: ['parameters', name], message: `only \`${TEXT_SEARCH}\` takes an object; a module of your own takes text, a number, true or false, null, or a list of those` });
  }
}).describe('One map: a module that turns one file into rows');

export type MapConfig = z.infer<typeof MapConfigSchema>;

/** One reduce of the project. Its keys are held as a map's are. */
const ReduceConfigSchema = z.strictObject({
  module: ModuleSchema.regex(/^(?!vat:)/, 'VAT ships no reduce: give the path of a module of your own, relative to this config file')
    .describe(`The TypeScript or JavaScript file whose default export is a \`defineReduce({...})\`, ${OF_THE_REPOSITORY}`),
  rows: keyedRecord(AdopterNameSchema, z.string().min(1)).refine((rows) => Object.keys(rows).length > 0, 'give a statement for each list of rows the module asks for')
    .meta({ minProperties: 1 })
    .describe('For each list of rows the module asks for, by its name, the SQL statement that gives them. It may read whatever a check may, another reduce\'s tables included, and calls only functions whose answer is fixed: nothing random, no clock or time zone, and none of SQLite\'s mathematical functions, `floor` and `mod` included. A date function takes a stored date, and not `now`. Its columns are those the module declares for the list, and `root`, by which VAT splits the rows, for a reduce runs once for each root; a run of one root may leave `root` out.'),
  parameters: keyedRecord(AdopterNameSchema, z.union([scalarParameter, z.array(scalarParameter)], OWN_PARAMETER_WANTED)).optional()
    .describe(PARAMETER_OF_A_MODULE),
}).describe('One reduce: a module that turns the rows of many files into rows');

export type ReduceConfig = z.infer<typeof ReduceConfigSchema>;

/** A map's or a reduce's name. A built-in's is one word, so two words or more can never meet one. */
const ModuleNameSchema = AdopterNameSchema.regex(/_/, 'Use at least two words joined by `_`: one word is a name VAT keeps for its own');

/**
 * Resources section of project configuration.
 *
 * 🔑 **Strict, and the reason is the same one `ValidationConfigSchema` gives.** A
 * mistyped key is the failure this block is most likely to see, and a
 * passthrough object would ACCEPT `cheks:` and then STRIP it: the parse
 * succeeds, so every rule under the typo is gone and nothing anywhere says so.
 * A config whose only spelling is `cheks:` reads as one that declared no checks
 * at all, and one that also spells `checks:` correctly keeps that half and loses
 * the other silently — with `checks` present, `vat resources check`'s loud
 * "no checks are declared" warning cannot even fire. The silent outcome is an
 * unenforced RULE: the adopter believes a gate exists and it never runs.
 *
 * ⚠️ **"Every nested block here is already strict" is what this docstring used to
 * say, and it was FALSE.** `ResourceCheckSchema`, `ValidationConfigSchema` and
 * `LinkAuthConfigSchema` are strict; {@link CollectionConfigSchema},
 * `CollectionValidationSchema` and `ExternalUrlValidationSchema` are NOT, so a
 * misspelled key inside a collection is still accepted and stripped today. That
 * is the same defect this block was tightened to close, one level down, and it
 * is left open deliberately rather than by oversight: tightening it is a second
 * breaking change for every adopter config in the wild, and this repo has
 * already learned the hard way (see `config-issues.ts`) that such a change needs
 * its own CHANGELOG note and its own real-adopter run rather than a ride-along
 * in someone else's PR. Do not "restore" the old sentence; close the gap or
 * leave the warning.
 */
export const ResourcesConfigSchema = z.strictObject({
  include: z.array(z.string()).optional()
    .describe('Global default include patterns for the SCANNING lane — `vat resources scan` and `vat resources validate`. ⚠️ It does NOT scope the projection, so it does not scope `vat resources query` or `vat resources check`: those read the tracked tree. See `exclude` for the measurement.'),
  exclude: z.array(z.string()).optional()
    .describe('Global default exclude patterns for the SCANNING lane — `vat resources scan` and `vat resources validate`. ⚠️ **It does NOT constrain the projection**, so `vat resources query` and `vat resources check` still see every path listed here. That is what a projection IS — the tree, not a view of it — and `.gitignore` IS honoured, so this is not a junk-enumeration problem. Measured on one adopter: `scan` reported 1,473 files while the same tree\'s projection held 11,685 members, 142 of them under a directory listed here. A check written against a path you excluded will fire on it; narrow the check\'s own SQL with a `WHERE path NOT LIKE …` predicate.'),
  collections: keyedRecord(z.string(), CollectionConfigSchema).optional()
    .describe('Named collections of resources'),
  validation: ValidationConfigSchema.optional()
    .describe('Validation framework config: severity overrides and per-code allow entries (applied inside ResourceRegistry.validate)'),
  linkAuth: LinkAuthConfigSchema.optional()
    .describe('Authenticated external link resolution config (issue #113 / link-auth engine)'),
  checks: keyedRecord(z.string(), ResourceCheckSchema).superRefine((checks, context) => {
    // 🔑 One identity per check: findings, the progress log and cost records are keyed on the name.
    for (const name of Object.keys(checks).filter((key) => BUILTIN_CHECK_NAMES.includes(key))) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: `"${name}" is a built-in check's name, and the built-in always runs, so rename this check`
          + ' (a copy of a built-in\'s sqlTwin needs a name of its own).',
      });
    }
  }).optional()
    .describe('Named SQL assertions over the resource projection, run by `vat resources check`. Each key becomes a CUSTOM:<name> validation code. A key may not be a built-in check\'s name.'),
  extractors: ExtractorsConfigSchema.optional()
    .describe('Structured-row extractors: which files become rows in which relations. Absent: every extractor runs on its defaults only.'),
  maps: keyedRecord(ModuleNameSchema, MapConfigSchema).optional()
    .describe('Maps this project wrote, by name. Each one\'s tables are `<map>__<table>` in a check or a query, beside `<map>__routes`, which says what became of each file. A map runs only when a check or query names one of its tables, or a reduce that runs does.'),
  reduces: keyedRecord(ModuleNameSchema, ReduceConfigSchema).optional()
    .describe('Reduces this project wrote, by name. Each one\'s tables are `<reduce>__<table>` in a check, a query or another reduce, with `root` and `seq` beside the columns it declares. A reduce runs, every time, only when a check or query names one of its tables, or another reduce that runs does. It shares no name with a map, and none may read itself through others.'),
  unmapped: z.array(MapGlobSchema).optional()
    .describe('Globs, anchored at the project root, of files that reach no map. They keep the `data__*` and `ts__*` rows `resources.extractors` gives them.'),
  typescript: TypeScriptConfigSchema.optional()
    .describe('TypeScript module-resolution inputs for the `tsconfig_*` relations'),
}).superRefine(({ maps = {}, reduces = {} }, context) => {
  for (const name of Object.keys(reduces).filter((each) => Object.hasOwn(maps, each))) {
    context.addIssue({ code: 'custom', path: ['reduces', name], message: 'a map has this name, and its tables and the reduce\'s would share theirs: rename one' });
  }
  const loop = reduceLoop(reduces);
  if (loop === undefined) return;
  const readers = loop.map((name) => `\`${name}\``).join(' reads ');
  context.addIssue({ code: 'custom', path: ['reduces', String(loop[0])], message: `no reduce may read itself, directly or through others: ${readers}` });
}).describe('Resources section of project configuration');

export type ResourcesConfig = z.infer<typeof ResourcesConfigSchema>;

// ---------------------------------------------------------------------------
// Skill packaging configuration (self-contained — no schema dependency)
// ---------------------------------------------------------------------------

/**
 * A rule for excluding references from a skill bundle.
 */
export const ExcludeReferenceRuleSchema = z.strictObject({
  // ⚠️ Relative to the PROJECT root, not the skill root — this said "skill root" and was wrong.
  // `walk-link-graph.ts:650` matches against `safePath.relative(options.projectRoot, targetPath)`
  // and `skill-packager.ts:607` passes the project root, so a pattern written against the skill
  // root silently matches nothing.
  patterns: z.array(z.string()).describe('Glob patterns matched against path relative to project root'),
  template: z.string().optional().describe('Handlebars template for rewriting links to matched files'),
});

/**
 * Configuration for excluding references from a skill bundle.
 */
export const ExcludeReferencesFromBundleSchema = z.strictObject({
  rules: z.array(ExcludeReferenceRuleSchema).optional().default([]),
  defaultTemplate: z.string().optional().describe('Handlebars template for non-bundled links that don\'t match any rule'),
});

/**
 * A file entry mapping a source path to a destination path in the skill output.
 *
 * Used for build artifacts, unlinked files, and routing overrides.
 * - source: path relative to project root (where vibe-agent-toolkit.config.yaml lives)
 * - dest: path relative to the skill's output directory (sibling to SKILL.md)
 * - integrity (optional): byte-verify the copied set against the matched source set at build time
 */
export const SkillFileEntrySchema = z.strictObject({
  source: z.string().min(1)
    // A `..` segment AFTER a glob's static base is a malformed PATTERN, not a
    // path. `glob` honors it and climbs above the base the pattern is resolved
    // against, so `expandGlobEntry` cannot expand it safely at any phase and
    // throws — killing the build. The pre-build gate has no bucket for that
    // verdict (its three buckets cover dropped / all-refused / unmatched), so a
    // config that could never build passed `vat skills validate` silently and
    // died at copy time. Rejecting it here makes the config unloadable, which
    // every lane already surfaces through the existing config-error path — no
    // new validation code, and the runtime throw becomes unreachable
    // defense-in-depth rather than the only guard.
    //
    // Only the MAGIC REMAINDER is constrained. The static base may legitimately
    // begin with `..` — that is the deliberate sibling-base monorepo feature —
    // and a non-glob source is an ordinary path, so neither is touched here.
    .refine(
      (s) => !hasParentTraversalSegment(globMagicRemainder(s)),
      {
        error:
          "source must not contain a '..' segment after its static base: parent-directory " +
          'traversal inside the glob portion escapes the base the pattern is resolved against',
      },
    )
    .describe('Source path relative to project root'),
  dest: z.string().min(1)
    // Containment guard (zip-slip class): dest is OUR config output and is joined
    // onto the skill output directory at build time, so it must stay inside it.
    // Reject absolute paths (POSIX `/…`, Windows `C:\…`, UNC) and any `..`
    // traversal segment. Defense-in-depth: copy sites also route through
    // safePath.joinUnderRoot().
    .refine(
      (d) => !isAbsoluteAnyPlatform(d) && !hasParentTraversalSegment(d),
      {
        error:
          'dest must be a relative path contained in the skill output directory: ' +
          'no absolute paths (e.g. "/etc/x" or a Windows drive path) and no ".." traversal segments',
      },
    )
    .describe('Destination path relative to skill output directory'),
  integrity: z.boolean().optional().describe('When true, the build asserts the copied dest set exactly matches the matched source set and each file is byte-identical (a future copy-time check; late-bound)'),
});

export type SkillFileEntry = z.infer<typeof SkillFileEntrySchema>;

/**
 * A single declared executable a skill ships.
 *
 * Populates two downstream consumers:
 * - `toolExpectations.mustRun: ["csvsum"]` (eval grading) references an executable
 *   by a stable NAME. Name resolution (defined here, implemented in a later
 *   task): the referenced name matches either (a) this entry's `path` basename
 *   with its extension stripped (e.g. `path: "scripts/csvsum.py"` → name `"csvsum"`),
 *   or (b) the exact `path` string. Callers should try (a) then fall back to (b).
 * - Phase L launch-guidance linting uses `kind` + `howInvoked` to statically
 *   check that a skill's documented invocation matches its declared executable
 *   kind (e.g. flagging a `python` executable documented as run via `node`).
 */
export const SkillExecutableEntrySchema = z.strictObject({
  path: z.string().min(1).describe('Path to the executable, relative to the skill root'),
  kind: z.enum(['node', 'python', 'shell', 'pwsh', 'binary'])
    .describe('Executable kind (informs launch-guidance linting)'),
  howInvoked: z.string().min(1)
    .describe('Canonical human invocation, e.g. "uv run csvsum.py" or "node dist/csvsum.mjs"'),
});

export type SkillExecutableEntry = z.infer<typeof SkillExecutableEntrySchema>;

/**
 * A typed "skill source" descriptor as it appears in vibe-agent-toolkit.config.yaml.
 *
 * This is the CONFIG representation. Staging maps it onto the
 * runtime `SkillSource` union before calling `resolveSkillSource`. Kept here so
 * `configure`/`run` parse a single strict source of truth.
 */
export const SkillSourceDescriptorSchema = z.union([
  z.strictObject({ workspace: z.string().min(1) }),
  z.strictObject({ npm: z.string().min(1) }),
  z.strictObject({ url: z.string().min(1), sha256: z.string().min(1).optional() }),
  z.strictObject({ path: z.string().min(1) }),
  z.strictObject({ vendored: z.literal(true) }),
]).describe('Typed skill source: workspace | npm | url(+sha256) | path | vendored');

export type SkillSourceDescriptor = z.infer<typeof SkillSourceDescriptorSchema>;

/**
 * Per-skill `test:` block for `vat skill test`. Strict — unknown keys are a
 * config error (Postel: this is vat-produced/validated data, §schema strategy).
 * Every field is optional; omitted knobs fall back to built-in defaults.
 */
export const TestConfigSchema = z.strictObject({
  model: z.string().min(1).optional()
    .describe('Pinned model for reproducibility (default: a fixed model, not "whatever the caller has")'),
  maxTurns: wholeNumber().positive().optional()
    .describe('Per-spawn cap on executor/grader turns'),
  maxBudgetUsd: numberOrInfinity().refine((value) => value > 0, { error: 'Too small: expected number to be >0' }).meta({ exclusiveMinimum: 0 }).optional()
    .describe('Hard USD budget cap passed to the CLI'),
  timeout: wholeNumber().positive().optional()
    .describe('Wall-clock timeout in seconds'),
  stall: wholeNumber().positive().optional()
    .describe('Stall-watchdog seconds (kill on no stream output)'),
  evals: z.string().min(1).optional()
    .describe('Which evals.json to grade against: a path relative to the skill source, an absolute path, or an npm bare specifier (resolved via the target package\'s exports map). A suite outside the skill tree is the normal case when the skill is not the one you authored. The CLI flag --evals resolves against the current directory instead.'),
  auth: z.enum(['inherit', 'subscription', 'api-key', 'auto']).optional()
    .describe('Auth-mechanism selection (default: inherit)'),
  requireAuth: z.enum(['subscription', 'api-key']).optional()
    .describe('Fail-fast guard: preflight exits 2 if effective mechanism is not this'),
  baseline: z.boolean().optional()
    .describe('Run the opt-in with/without A/B baseline (default: false)'),
  skillCreator: SkillSourceDescriptorSchema.optional()
    .describe('Source for skill-creator (default: { vendored: true })'),
  with: z.array(SkillSourceDescriptorSchema).optional()
    .describe('Required companion skills to stage alongside the subject (invocable by it); the run fails if a source cannot be resolved.'),
  optional: z.array(SkillSourceDescriptorSchema).optional()
    .describe('Optional companion skills; staged if resolvable, skipped with a warning otherwise.'),
  /**
   * Shell command to run once, before staging, to generate build artifacts.
   * Runs with cwd = config root (directory containing vibe-agent-toolkit.config.yaml).
   * Useful when a skill references a generated file (e.g. `node scripts/report.mjs`)
   * that is produced by a bundler step and not committed to source.
   * A non-zero exit code aborts the run (preflight failure, exit 2).
   */
  env: keyedRecord(z.string(), z.string()).optional()
    .describe('Feature B: explicit env var injections for the executor spawn. Values support ${fixturesDir}, ${stagedSkillDir}, ${harnessRoot}, ${resultsDir} interpolation. ${fixturesDir} is PER-EVAL: it names the staged workspace for that one eval (a fixtures/ dir beneath the executor working directory), so the eval must declare input files; the other tokens are run-scoped. Protected names (PATH, auth, model, admin) cannot be overridden.'),
  passEnv: z.array(z.string().min(1)).optional()
    .describe('Feature A: names of host env vars to forward to the executor spawn if present. Protected names are ignored with a warning.'),
  build: z.string().min(1).optional()
    .describe('Shell command run once, before staging, to generate build artifacts (cwd = config root)'),
}).describe('Per-skill vat skill test configuration');

export type TestConfig = z.infer<typeof TestConfigSchema>;

/**
 * A skill's `validation`: the shared framework config, less the codes a file not
 * admitted is reported under. Those resolve under `resources.validation` alone —
 * every skill lane splits them out before its own framework runs — so a skill
 * key naming one would parse and do nothing. Refused here, naming where it goes.
 */
const SkillValidationConfigSchema = ValidationConfigSchema.superRefine((config, context) => {
  for (const field of ['severity', 'allow'] as const) {
    for (const code of Object.keys(config[field] ?? {})) {
      if (!(NOT_ADMITTED_CODE_LIST as readonly string[]).includes(code)) continue;
      context.addIssue({
        code: 'custom',
        path: [field, code],
        message: `\`${code}\` reports a file the resource crawl did not admit, and only`
          + ' `resources.validation` resolves it — a skill\'s `validation` never sees it.'
          + ` Move this \`${field}\` entry to \`resources.validation.${field}\`.`,
      });
    }
  }
});

/**
 * Skill packaging configuration.
 *
 * Controls how a skill is bundled: link-follow depth, resource naming,
 * reference exclusion rules, and validation overrides.
 */
export const SkillPackagingConfigSchema = z.strictObject({
  publish: z.boolean().optional()
    .describe('Whether this skill is published for distribution (default: true). Set to false for in-development skills.'),
  linkFollowDepth: z.union([wholeNumber().min(0), z.literal('full')]).optional(),
  resourceNaming: z.enum(['basename', 'resource-id', 'preserve-path']).optional(),
  stripPrefix: z.string().optional(),
  excludeNavigationFiles: z.boolean().optional(),
  excludeReferencesFromBundle: ExcludeReferencesFromBundleSchema.optional(),
  validation: SkillValidationConfigSchema.optional()
    .describe('Validation framework config: severity overrides and per-path allow entries. Not the codes of a file not admitted (RESOURCE_UNREADABLE, RESOURCE_PARSE_LIMIT_EXCEEDED, RESOURCE_PARSE_WORKER_DIED): those belong in resources.validation.'),
  targets: z.array(z.enum(['claude-chat', 'claude-cowork', 'claude-code'])).optional()
    .describe('Declared runtime targets for this skill. Suppresses non-applicable compat verdicts.'),
  files: z.array(SkillFileEntrySchema).optional().describe('Explicit source→dest file mappings for build artifacts, unlinked files, or routing overrides'),
  test: TestConfigSchema.optional()
    .describe('vat skill test configuration for this skill'),
  executables: z.array(SkillExecutableEntrySchema).optional()
    .describe('Declared executables the skill ships — stable names for eval toolExpectations + launch-guidance linting'),
}).describe('Skill packaging configuration');

export type SkillPackagingConfig = z.infer<typeof SkillPackagingConfigSchema>;

// NOTE: project-config has no generated JSON Schema generator (unlike packages with generate:schemas script); Zod schema is the tracked source of truth.

/**
 * Skills discovery and packaging configuration.
 *
 * Defines how to find SKILL.md files and how to package them.
 */
export const SkillsConfigSchema = z.strictObject({
  include: z.array(z.string()).min(1).describe('Glob patterns to find SKILL.md files (e.g., "skills/**/SKILL.md")'),
  exclude: z.array(z.string()).optional().describe('Glob patterns to exclude'),
  defaults: SkillPackagingConfigSchema.optional().describe('Default packaging config for all skills'),
  config: keyedRecord(z.string(), SkillPackagingConfigSchema).optional().describe('Per-skill packaging config overrides (keyed by skill name)'),
}).describe('Skills discovery and packaging configuration');

export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

// ---------------------------------------------------------------------------
// Closure-defined extents (zones.md §7.3)
// ---------------------------------------------------------------------------

/**
 * A **closure-defined extent**: everything reachable from one root document by
 * following declared reference forms, bounded by a depth and narrowed by globs.
 *
 * ## Why this is config data rather than a plugin API
 *
 * zones.md §7.3's adequacy test is that a built-in extent must be expressible
 * the way a config-declared one would be. Without this primitive, closure-shaped
 * extents — which is what a *skill bundle* is — would need privileged code, and
 * that test and the declarative-only rule could not both hold.
 *
 * The primitive is not new behaviour: `SkillPackagingConfigSchema`'s
 * {@link SkillPackagingConfigSchema} `linkFollowDepth` and
 * `excludeReferencesFromBundle` already *are* a closure declaration, spelled
 * once for one privileged walker. The union of {@link maxDepth} and
 * {@link refusals} here is the same pair, generalized and named — including the
 * `excludeReferencesFromBundle` property that made it a *list of rules* rather
 * than one flat pattern set: first match wins, and the winner is named.
 *
 * ## Declarative data only — never project-supplied code
 *
 * Patterns, bindings, metadata, a named resolver, and this primitive. A resolver
 * *function* from config would be a code-execution surface and would break the
 * promise that extensible tagging adds no plugin API. Every field below is inert
 * data a contributor interprets.
 *
 * ```yaml
 * extents:
 *   my-skill-bundle:
 *     kind: skill
 *     closureFrom: skills/foo/SKILL.md
 *     follow: [markdown-link, markdown-link-reference]
 *     maxDepth: 3
 *     refusals:
 *       - label: DIRECTORY_TARGET          # opaque to the primitive; it only reports it
 *         kinds: ['directory']
 *       - label: NAVIGATION_FILE
 *         basenames: ['README.md']
 *       - label: EXCLUDED_BY_PATTERN
 *         patterns: ['*.test.md']
 *     admitPaths: ['notes/CLAUDE.md']
 * ```
 *
 * ## An ORDERED refusal cascade, and one override that outranks all of it
 *
 * ⚠️ **{@link refusals} is a cascade, not a set of independent filters: the order
 * IS the behaviour.** Each rule carries a {@link ExtentRefusalRuleSchema.label},
 * the first rule that matches wins, and that winner's label is what the closure
 * reports as the refusal's `realization_conditions.code`. A candidate that
 * matches two rules is therefore attributed to the EARLIER one, exactly as
 * `walk-link-graph.ts`'s `classifyExclusion` attributes a directory that is also
 * pattern-matched to `directory-target`. Reordering the array repicks which
 * label a refusal reports, so this array must never be rewritten as a set, a
 * record, or anything else whose iteration order is incidental.
 *
 * {@link admitPaths} is not part of the cascade: it outranks every rule in it,
 * for the same reason `closureFrom` does. A refusal is not merely "not a member":
 * the closure does not traverse THROUGH a refused candidate, so the subtree
 * reachable only via that candidate is refused with it.
 *
 * ## Four matchers per rule, because no one predicate expresses the other three
 *
 * A basename set is not a path glob (case-insensitive filesystems generate
 * spellings no alternation enumerates), an entity kind is not a path at all
 * (a directory's path is shaped exactly like a file's), and a boolean column of
 * the realization row — `gitignored`, `exists`, `isSymlink` — is not derivable
 * from any of the three. WITHIN one rule the four are unordered — they all yield
 * that rule's single label — so a caller that needs two matchers distinguished
 * writes two rules.
 *
 * {@link ExtentRefusalRuleSchema.flags} is the generic one: it names a COLUMN,
 * not a concept, so `{ gitignored: true }` and `{ isSymlink: true }` are the same
 * feature and neither is privileged in the primitive. That is deliberate — the
 * closure knows nothing about git, and a `refuseGitignored: true` knob would have
 * hardcoded one caller's vocabulary into a primitive whose whole premise is that
 * the vocabulary belongs to the declaration.
 *
 * ⚠️ **A column matcher can only be as good as its producer.** `flags` is what
 * turned "the walker consults a git oracle and the closure cannot" into a plain
 * column read — but `resource_realizations.gitignored` is filled only when the
 * population was given a USABLE `GitTracker`, and `exists` is never `false` for a
 * link target at all (a path that is not on disk is never enumerated, so no
 * realization exists to match). A rule keyed on a column its producer never
 * varies is a rule that cannot fire, and it fails SILENTLY — unlike a rule naming
 * a column that does not exist, which the closure throws on. Check the producer
 * before believing a matcher expresses something.
 *
 * {@link ExtentRefusalRuleSchema.payload} is the other half of that premise. A
 * label names a refusal in the caller's vocabulary; a payload carries the rest of
 * it — anything about the rule the caller will want back at the refusal and the
 * primitive has no column for. It rides through to
 * `realization_conditions.matchedPayload` verbatim, uninterpreted, so extending a
 * caller's rule vocabulary never becomes a change to this schema.
 *
 * ## Every optional field carries a default, deliberately
 *
 * The parsed shape is handed to a contributor through `PopulateOptions.parameters`,
 * which is `JsonValue`-typed, and under `exactOptionalPropertyTypes` an optional
 * property admits `undefined` — which `JsonValue` excludes. Defaulting rather
 * than leaving fields optional makes the *output* type total, so a parsed
 * declaration is assignable to `JsonValue` with no cast at the seam that records
 * it verbatim on `zone_provenance.parameterSet`.
 */
export const ExtentRefusalRuleSchema = z.strictObject({
  label: z.string().min(1)
    .describe('OPAQUE name for this refusal, reported verbatim as the realization_conditions.code of every candidate this rule refuses. The primitive never interprets it: a caller that wants the shipped skill walker\'s vocabulary supplies that vocabulary here, and a caller with its own supplies its own. Required, because a refusal with no label is the payload-free verdict this rule shape exists to replace.'),
  patterns: z.array(z.string().min(1)).default([])
    .describe('Globs (picomatch, dot: true) matched against a candidate member\'s root-relative path. A refused file is neither admitted nor traversed through.'),
  basenames: z.array(z.string().min(1)).default([])
    .describe('Basenames matched CASE-INSENSITIVELY against a candidate member\'s basename, e.g. "README.md". Deliberately NOT a glob: patterns matches a root-relative PATH, and a brace alternation over that path cannot enumerate the spellings a case-insensitive filesystem generates freely (Readme.md, README.MD, ReadMe.md), so the glob approximation silently under-matches exactly the spellings that occur in the wild. Folding is toLowerCase(), never toLocaleLowerCase() — see basenameMatcher in agent-skills/src/validators/validation-rules.ts.'),
  kinds: z.array(z.string().min(1)).default([])
    .describe('resources.kind values refused, e.g. "directory". This is the only way a declaration can refuse a DIRECTORY target: a directory\'s path is shaped like any other path, so no glob over the path can express the distinction — the entity kind can.'),
  flags: keyedRecord(z.string().min(1), z.boolean()).default({})
    .describe('BOOLEAN COLUMNS of the candidate\'s resource_realizations row, as column name → the value that refuses, e.g. { "gitignored": true } or { "gitignored": true, "exists": true }. CONJUNCTIVE within the record — every named column must equal its declared value — which is the only way to state a guarded rule such as walk-link-graph.ts\'s existence-gated gitignore branch; an empty record never matches. The column name is NOT an open vocabulary the way kinds is: a realization row has a fixed shape, so a name no boolean column carries is a rule that could never fire and the closure THROWS on it rather than silently refusing nothing.'),
  payload: JsonValueSchema.default(null)
    .describe('OPAQUE caller data about this rule, copied verbatim onto realization_conditions.matchedPayload for every candidate it refuses and NEVER interpreted by the primitive — the same contract label has, for facts that are not a name. It exists because a caller\'s rule carries vocabulary the primitive has no column for: the skill translation puts an excludeReferencesFromBundle rule\'s index and its template here, neither of which a closure could be taught without hardcoding one caller\'s domain. Null when the caller declares none.'),
}).describe('One labelled refusal rule of a closure extent\'s ordered cascade. The four matchers are unordered WITHIN a rule (they share the one label); ACROSS rules the array order is behaviour.');

export type ExtentRefusalRule = z.infer<typeof ExtentRefusalRuleSchema>;

/**
 * How a closure INTERPRETS the reference tokens it follows.
 *
 * A `blob_references` row carries the token *exactly as authored*, so
 * interpretation is a property of the reader — and different readers genuinely
 * disagree. `href` is VAT's general RFC 3986 reading, through
 * `resolveLocalHref`. `claude-import` is Claude Code's `@`-import dialect, in
 * which three of those rules are different: a leading `@` is stripped, `~/`
 * expands to the home directory, and a leading `/` is filesystem-absolute rather
 * than root-relative.
 *
 * The vocabulary lives here, beside the declaration that carries it; the
 * BEHAVIOUR lives in `projection/contributors/reference-dialect.ts`, which
 * delegates to `resolveLocalHref` rather than reimplementing it.
 */
export const ReferenceDialectSchema = z.enum(['href', 'claude-import'])
  .describe('How reference tokens are interpreted — RFC 3986 ("href") or Claude Code\'s @-import dialect ("claude-import")');

export type ReferenceDialect = z.infer<typeof ReferenceDialectSchema>;

export const ExtentDeclarationSchema = z.strictObject({
  kind: ZoneKindSchema
    .describe('The resolution_contexts.kind this extent has, e.g. "skill". Open vocabulary; must match the kind the contributor is registered under.'),
  closureFrom: z.string().min(1)
    .describe('Root-relative path of the extent root — the one member admitted unconditionally, before any traversal. A reference that resolves BACK to it is skipped in silence: the root is a member by declaration, so a self-link has nothing left to refuse and nothing for the hop budget to hold back, and a row about it would contradict the admission. That is the same verdict walk-link-graph.ts gives a link back to its own skillRootPath.'),
  follow: z.array(ReferenceSyntacticFormSchema).default(['markdown-link', 'markdown-link-reference', 'markdown-definition'])
    .describe('Which blob_references syntactic forms the closure traverses under the "href" dialect. Defaults to the three markdown forms; an @-prefixed or bare token is ambiguous at the blob layer, so following one is an explicit choice. MUST be [] under "claude-import", whose edges are harness_blob_imports rather than blob_references — a form list there would read as a filter that filters nothing.'),
  referenceDialect: ReferenceDialectSchema.default('href')
    .describe('Which edges this closure follows and how it INTERPRETS them. Defaults to "href": blob_references rows of the follow forms, resolved under RFC 3986 through resolveLocalHref. "claude-import" is Claude Code\'s own @-import reading of a CLAUDE.md, rules file or anything they import: the edges are harness_blob_imports rows — the harness\'s extractor, not VAT\'s lexer — resolved as the harness resolves them: ~ and ~/ expand to the home directory (landing OUTSIDE the corpus, which is the healthy state the vendor recommends for sharing instructions across worktrees), a leading / is filesystem-absolute, anything else is relative to the importing file\'s directory, with no percent-decoding. Inert data, so it rides onto zone_provenance.parameterSet verbatim and the store correctly treats two runs over one tree under different dialects as two different questions.'),
  maxDepth: z.union([wholeNumber().min(0), z.literal('full')]).default('full')
    .describe('Reference hops from the root, or "full" for an unbounded closure. Same union as skills packaging linkFollowDepth, so one concept has one spelling.'),
  traverseGlobs: z.array(z.string().min(1)).min(1).nullable().default(null)
    .describe('Which targets this closure walks THROUGH, as root-relative globs (dot files included). A target matching none is a LEAF: admitted as a member WITHOUT being charged against maxDepth — bundling it enqueues nothing, so there is no hop for the budget to bound — and never traversed, so its own references are not this extent\'s edges. Checked BEFORE the depth bound and AFTER the refusal cascade, which is the order walk-link-graph.ts checks them in. Null (the default) means every target is a door and every target is charged. An EMPTY list is refused: it would walk through nothing while reading like "no restriction". The build lanes declare the glob their registry crawls (["**/*.md"]), because walk-link-graph.ts traverses registry MEMBERS — a parser-kind rule is wider, since .txt and README parse as markdown yet ship unopened. The root is always traversed.'),
  refusals: z.array(ExtentRefusalRuleSchema).default([])
    .describe('ORDERED refusal cascade — FIRST MATCH WINS, and the winning rule\'s label is what the refusal reports as its condition code. THE ORDER IS BEHAVIOUR: a candidate matching two rules is attributed to the earlier one, the same way walk-link-graph.ts\'s classifyExclusion attributes a directory that is also pattern-matched to "directory-target" rather than to "pattern-matched". Never rewrite this as a set or a record. A refused candidate is neither admitted nor traversed through, so the subtree reachable only through it is refused with it.'),
  admitPaths: z.array(z.string().min(1)).default([])
    .describe('Exact root-relative paths admitted even when a refusals rule matches them. The same rule closureFrom already gets: an explicit declaration outranks a net, because a glob never named the file it caught. Checked BEFORE the cascade, so an admitted path never reports a refusal label. Matched by exact string equality against the root-relative, forward-slashed path — never a prefix or glob test, since the explicit-vs-glob distinction is the whole point of the field.'),
}).superRefine((declaration, context) => {
  // One field, one meaning: under `claude-import` the edges are not
  // blob_references rows, so a form list could only ever be ignored.
  if (declaration.referenceDialect === 'claude-import' && declaration.follow.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['follow'],
      message: 'follow must be [] under referenceDialect "claude-import": its edges are harness_blob_imports rows, which no syntactic form selects',
    });
  }
}).describe('A closure-defined extent declaration (zones.md §7.3)');

export type ExtentDeclaration = z.infer<typeof ExtentDeclarationSchema>;

/**
 * Closure-defined extents, keyed by extent name.
 *
 * The key is the extent's within-root discriminator — it becomes the
 * `resolution_contexts.contextId` suffix — so two declarations under one root
 * cannot collide, and the same name under two federated roots stays distinct.
 */
export const ExtentsConfigSchema = keyedRecord(z.string().min(1), ExtentDeclarationSchema)
  .describe('Closure-defined extents, keyed by extent name');

export type ExtentsConfig = z.infer<typeof ExtentsConfigSchema>;

// ---------------------------------------------------------------------------
// Claude marketplace configuration
// ---------------------------------------------------------------------------

/**
 * A plugin entry's `externalSource` — a reference to a plugin published in
 * ANOTHER marketplace/repo, never built or copied by VAT. Emitted verbatim as
 * the `source` object in the generated marketplace.json, matching the official
 * Claude Code marketplace source shapes (see
 * `packages/agent-skills/src/schemas/marketplace-manifest.ts`, the reading
 * side of this same union, confirmed against real entries from
 * `anthropics/claude-plugins-official`).
 *
 * This is how one marketplace cherry-picks a plugin out of another without
 * vendoring its files: Claude Code resolves `source` at install time, so the
 * referenced plugin stays a single source of truth wherever it is actually
 * maintained.
 */
export const ExternalPluginSourceSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('github'),
    repo: z.string().min(1).describe('owner/repo'),
    ref: z.string().optional().describe('Branch or tag (default: the repo default branch)'),
    sha: z.string().optional().describe('Pin to an exact commit (overrides ref for reproducibility)'),
  }),
  z.strictObject({
    source: z.literal('url'),
    url: z.url(),
    ref: z.string().optional(),
    sha: z.string().optional(),
  }),
  z.strictObject({
    source: z.literal('npm'),
    package: z.string().min(1),
    version: z.string().optional(),
    registry: z.string().optional(),
  }),
  z.strictObject({
    source: z.literal('pip'),
    package: z.string().min(1),
    version: z.string().optional(),
    registry: z.string().optional(),
  }),
]).describe('External plugin source, passed through verbatim to marketplace.json');

export type ExternalPluginSource = z.infer<typeof ExternalPluginSourceSchema>;

/**
 * A plugin entry within a Claude marketplace configuration.
 *
 * Supports full Claude plugin bundling:
 * - `skills`: pool-to-plugin selector (`"*"` or array of skill name selectors). Imports
 *   pool skills (built by `vat skills build`) into the plugin bundle.
 * - `source` (optional): path to plugin dir (default: plugins/<name>). Tree-copied verbatim.
 * - `files` (optional): explicit source->dest mappings for artifacts built outside the plugin dir.
 * - `exclude` (optional): patterns the verbatim tree-copy must skip — a glob, or a bare
 *   directory name (with or without a trailing slash), which covers its whole subtree in
 *   both crawl lanes. Additive to the built-in exclusions (`.claude-plugin/`,
 *   agent-instruction files); for project-specific junk only. A pattern that matches
 *   nothing is warned about, never silently ignored.
 * - `externalSource` (optional): reference a plugin published in another marketplace/repo
 *   instead of building one locally. Mutually exclusive with `source`/`files`/`exclude`/
 *   `changelog`, and `skills` must be `[]` — an external plugin is never built or copied by
 *   VAT, only referenced.
 */
export const ClaudeMarketplacePluginEntrySchema = z.strictObject({
  name: z.string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Plugin name must be lowercase alphanumeric with hyphens (regex: ^[a-z0-9][a-z0-9-]*$)')
    .describe('Plugin name (lowercase alphanumeric with hyphens)'),
  description: z.string().optional()
    .describe('Plugin description'),
  skills: z.union([z.literal('*'), z.array(z.string())])
    .describe('Skills to include: "*" for all, or array of skill name selectors. Must be [] when externalSource is set'),
  source: z.string().optional()
    .describe('Path to plugin directory (default: plugins/<name>). Incompatible with externalSource'),
  files: z.array(SkillFileEntrySchema).optional()
    .describe('Explicit source→dest file mappings for compiled artifacts outside the plugin directory. Incompatible with externalSource'),
  exclude: z.array(z.string()).optional()
    .describe('Patterns (relative to the plugin source dir) to leave out of the verbatim tree-copy: a glob ("scratch/**"), or a directory name with or without a trailing slash ("scratch", "scratch/") which covers that directory and everything under it. Incompatible with externalSource'),
  version: z.string().regex(SEMVER_REGEX, {
    error: 'version must be a valid semver string (e.g., "1.2.3" or "1.0.0-rc.1")',
  }).optional()
    .describe('Per-plugin semver version (overrides root package.json:version for this plugin)'),
  changelog: z.string().optional()
    .describe('Path to per-plugin CHANGELOG (relative to plugin source dir; default: <source>/CHANGELOG.md if it exists). Incompatible with externalSource'),
  externalSource: ExternalPluginSourceSchema.optional()
    .describe('Reference a plugin published in another marketplace/repo. VAT never builds or copies it — the source object is emitted verbatim into marketplace.json. See ExternalPluginSourceSchema'),
}).superRefine((entry, ctx) => {
  if (entry.externalSource === undefined) return;
  const skillsIsEmpty = entry.skills !== '*' && entry.skills.length === 0;
  if (!skillsIsEmpty) {
    ctx.addIssue({
      code: 'custom',
      path: ['skills'],
      message: 'skills must be [] when externalSource is set — an external plugin is never built locally',
    });
  }
  for (const field of ['source', 'exclude', 'changelog'] as const) {
    if (entry[field] !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: `${field} is incompatible with externalSource — an external plugin is never built locally`,
      });
    }
  }
  if (entry.files !== undefined && entry.files.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['files'],
      message: 'files is incompatible with externalSource — an external plugin is never built locally',
    });
  }
}).describe('Plugin entry within a marketplace configuration');

export type ClaudeMarketplacePluginEntry = z.infer<typeof ClaudeMarketplacePluginEntrySchema>;

/**
 * Publish configuration for a Claude marketplace.
 * Controls where and how the marketplace is published to a Git branch or repo.
 */
export const ClaudeMarketplacePublishSchema = z.strictObject({
  branch: z.string().optional()
    .describe('Target branch name (default: claude-marketplace)'),
  remote: z.string().optional()
    .describe('Git remote name (e.g., "origin") or full URL (e.g., "https://github.com/org/marketplace-repo.git") for cross-repo publishing (default: origin)'),
  changelog: z.string().optional()
    .describe('Path to marketplace changelog (Keep a Changelog format; used during both build and publish, overriding project root CHANGELOG.md)'),
  readme: z.string().optional()
    .describe('Path to marketplace README (used during both build and publish, overriding project root README.md)'),
  license: z.string().optional()
    .describe('SPDX license identifier (e.g., "mit") or file path (e.g., "./LICENSE")'),
  sourceRepo: z.union([z.boolean(), z.string()]).optional()
    .describe('Source repo URL for commit metadata (false to disable, string to override)'),
}).describe('Publish configuration for marketplace distribution');

export type ClaudeMarketplacePublish = z.infer<typeof ClaudeMarketplacePublishSchema>;

/**
 * Configuration for a single Claude marketplace.
 */
export const ClaudeMarketplaceSchema = z.strictObject({
  owner: z.strictObject({
    name: z.string(),
    email: z.string().optional(),
  }).describe('Marketplace owner information'),

  skills: z.union([z.literal('*'), z.array(z.string())]).optional()
    .describe('Default skill filter for the marketplace — restricts which skills are available when plugins use skills: "*". Omit to allow all skills. This does NOT add skills directly; skills are always selected per-plugin.'),

  publish: ClaudeMarketplacePublishSchema.optional()
    .describe('Publish configuration for marketplace distribution'),

  plugins: z.array(ClaudeMarketplacePluginEntrySchema).min(1)
    .describe('Plugin groupings within this marketplace'),
}).describe('Configuration for a Claude plugin marketplace');

export type ClaudeMarketplaceConfig = z.infer<typeof ClaudeMarketplaceSchema>;

/**
 * Claude-specific section of project configuration.
 */
export const ClaudeConfigSchema = z.strictObject({
  managedSettings: z.string().optional()
    .describe('Path to managed-settings.json for schema validation (relative to config file)'),
  // The name is a directory under dist/.claude/plugins/marketplaces/ that `vat claude plugin
  // build` removes and rebuilds, so it must be exactly one path segment.
  marketplaces: keyedRecord(
    z.string().refine(isSingleFsSegment, {
      error: String.raw`marketplace name must be a single path segment (not empty, ".", or "..", and no "/", "\", NUL or drive prefix)`,
    }),
    ClaudeMarketplaceSchema,
  ).optional()
    .describe('Named map of Claude plugin marketplaces (never singleton)'),
}).describe('Claude-specific project configuration');

export type ClaudeConfig = z.infer<typeof ClaudeConfigSchema>;

/**
 * Global `vat skill test` configuration (top-level, NOT per-skill).
 *
 * Deliberately separate from the per-skill {@link TestConfigSchema}: `graderModel`
 * is a global grader/judge selection that applies across all skills' test runs,
 * whereas `TestConfigSchema` configures the model/harness under test for a single
 * skill. Mixing the two would let a per-skill override silently change the judge,
 * undermining cross-skill eval comparability.
 */
export const SkillTestGlobalConfigSchema = z.strictObject({
  graderModel: z.string().min(1).optional()
    .describe('Pinned grader/judge model for `vat skill test` grading (default: DEFAULT_GRADER_MODEL)'),
  concurrency: wholeNumber().positive().optional()
    .describe('Bounded-parallel executor→grader pipeline width (default: DEFAULT_CONCURRENCY)'),
}).describe('Global vat skill test configuration (graderModel, concurrency)');

export type SkillTestGlobalConfig = z.infer<typeof SkillTestGlobalConfigSchema>;

/**
 * One declared OKF (Open Knowledge Format) bundle.
 *
 * ## Why a root, and not an include glob
 *
 * OKF-ness is a property of a **directory**, not of a file. The spec's
 * conformance items make the population **maximal and spec-defined**: every
 * non-reserved `.md` anywhere beneath the root is a concept document and needs
 * parseable YAML frontmatter carrying a non-empty `type`. Only `index.md` and
 * `log.md` are reserved — *"All other `.md` files are concept documents."*
 *
 * 🔑 So there is deliberately **no `include`/`exclude` here**, and adding one
 * would be a defect rather than a convenience. A glob that matched fewer files
 * than the spec's population would let VAT certify a bundle as conformant while
 * a file it never read broke conformance — the same shape as the
 * `exclude ≠ projection` gap. If a subtree must not be part of a bundle, it
 * must not be under the bundle root.
 *
 * ## What a root may point at, in practice
 *
 * A root pointed at a pre-existing docs tree is almost never conformant on day
 * one, and the number is not close. Measured on this repo's own tracked `docs/`:
 * **75 concept documents, 18 with YAML frontmatter, 0 carrying a
 * `type:`, and no reserved `index.md`/`log.md` anywhere** — a bundle root there
 * is **0% conformant**. (A snapshot: it drifts as docs are added; re-measure
 * rather than trusting it.) That is not an argument against the feature;
 * it is the reason `root` names a purpose-built subtree in every case where the
 * alternative is retrofitting frontmatter onto every file in a general docs
 * directory. The spec offers no third option, and VAT does not invent one.
 *
 * ## The in-band version marker is a suspect, not an input
 *
 * A bundle-root `index.md` MAY carry `okf_version`. VAT **cross-checks** it and
 * never reads configuration out of it, mirroring how `package.json`'s
 * `vat.skills` is checked against config-driven discovery rather than driving
 * it. Config is the source of truth; the artifact is the suspect.
 *
 * ## Gate posture
 *
 * OKF §11's forgiveness list (*"a consumer MUST NOT reject … broken
 * cross-links"*) binds **consumers**. VAT is producer-side tooling for
 * publishers, so it is free to gate, and does: findings default to `error`.
 * An adopter may lower that per bundle. See
 * `docs/concepts/knowledge-interop-formats.md`.
 */
export const OkfBundleConfigSchema = z.strictObject({
  root: z.string().min(1)
    .describe('Bundle root directory, relative to the config file. Population is SPEC-DEFINED — every non-reserved .md beneath it — and is deliberately not narrowable by a glob.'),
  severity: z.enum(['error', 'warning', 'info']).optional()
    .describe('Severity for this bundle\'s conformance findings (default: "error"). VAT is producer-side, so it gates; §11\'s "MUST NOT reject" binds consumers, not publishers.'),
}).describe('One declared OKF bundle: a root directory whose population the spec defines');

export type OkfBundleConfig = z.infer<typeof OkfBundleConfigSchema>;

/**
 * OKF section of project configuration.
 */
export const OkfConfigSchema = z.strictObject({
  bundles: keyedRecord(z.string(), OkfBundleConfigSchema)
    .describe('Named map of OKF bundles (never singleton, mirroring claude.marketplaces)'),
}).describe('Open Knowledge Format bundles this project publishes');

export type OkfConfig = z.infer<typeof OkfConfigSchema>;

/**
 * Author-supplied fields for one emitted ARD entry.
 *
 * 🔑 Everything VAT can DERIVE is absent from this type on purpose. `identifier`,
 * `displayName`, `type`, `url`, `version`, `updatedAt`, `description` and `tags`
 * all come from surfaces VAT already holds, and asking an author to restate one
 * creates a second source of truth that can disagree with the first.
 *
 * What remains is what cannot be derived without fabricating it.
 *
 * ⚠️ **`representativeQueries` is prompted, never generated.** The ARD spec says
 * an entry without it *"cannot be found by search, which is what distinguishes
 * an ARD entry from a bare catalog entry"* — so the temptation to synthesise a
 * plausible set from a skill description is real. A wrong representative query
 * is worse than a missing one: it makes a resource discoverable for the wrong
 * task, and unlike a broken link nothing downstream ever reports it. ARD's own
 * conformance tester treats absence as a **warning**, not an error, so emitting
 * without them is exactly conformant and honest about what is missing. VAT may
 * PROPOSE candidates for a human to confirm; it must never write them silently.
 */
export const ArdEntryOverridesSchema = z.strictObject({
  representativeQueries: z.array(z.string().min(1)).optional()
    .describe('2-5 sample natural-language queries this resource serves. AUTHORED — VAT never generates these. Omitting them emits a conformance warning, which is the honest outcome.'),
  capabilities: z.array(z.string().min(1)).optional()
    .describe('Short skill/tool tokens enabling structured filtering without fetching the artifact'),
  type: z.string().min(1).optional()
    .describe('Override the media type derived from the declaring surface. Needed only for a surface VAT cannot derive a defensible type for.'),
}).describe('Author-supplied fields for one ARD entry; everything derivable is deliberately absent');

export type ArdEntryOverrides = z.infer<typeof ArdEntryOverridesSchema>;

/**
 * ARD (Agentic Resource Discovery) emission configuration.
 *
 * ## Emit, never depend
 *
 * ARD is **v0.91, status Proposal**. Emitting a document is cheap and revisable;
 * wiring internals to its shape is not. Nothing in VAT reads an ARD entry back,
 * and nothing derives behaviour from one.
 *
 * ## The publisher domain is required, because two things are anchored to it
 *
 * An entry's `identifier` is a domain-anchored URN —
 * `urn:air:<publisher>:<namespace>:<name>` — and `trustManifest.identity`'s trust
 * domain MUST align with that same `<publisher>` segment. Nothing else in
 * {@link ProjectConfigSchema} carries a domain, so it is asked for once here
 * rather than guessed from a git remote, which is a different fact.
 *
 * ## Types are derived from the declaring surface, and one of them is COINED
 *
 * ⚠️ `application/ai-skill+md` occurs **exactly once** in the whole ARD
 * specification, inside a JSON example, and is not among the two types the spec
 * names as *"de-facto community standards tracking towards formal
 * registration"*. VAT is **coining** it, not adopting a blessed type. Say so
 * wherever it is emitted. What makes this sound anyway is that ARD's envelope is
 * explicitly type-agnostic — §3.3 says the spec *"does not define or constrain"*
 * types — so a skill entry is *expressible*; that is enough to build on and must
 * not be sold as a vocabulary match.
 *
 * ⛔ There is no type for a Claude marketplace. `application/ai-catalog+json`
 * appears **nowhere** in the specification: `ai-catalog` survives only as ARD's
 * predecessor well-known path, and the vendored `ai-catalog.schema.json` is the
 * *container* schema (`AICatalogManifest`, requiring `specVersion` + `entries`),
 * not a value for an entry's `type`. A marketplace therefore emits only with an
 * explicit {@link ArdEntryOverridesSchema.shape.type}, and never by derivation.
 *
 * ⛔ An OKF bundle likewise has no blessed type — `application/okf-bundle` is an
 * open upstream issue (ards-project/ard-spec#27), not a fact.
 */
export const ArdTrustManifestConfigSchema = z.strictObject({
  // 🚨 `.min(1)` accepted a bare `attacker.com`, which is none of the three
  // forms this description advertises and carries no authority to bind — so the
  // one security-relevant check in the ARD lane was the one refused LATEST, at
  // emission, while publisher/baseUrl/namespace are all refused at load. Same
  // predicate as the emitter, for the same reason `isArdPublisherDomain` is.
  identity: z.string().min(1)
    .refine(
      isArdBindableIdentity,
      'trustManifest.identity must carry an authority VAT can bind to ard.publisher: an HTTPS FQDN URI ("https://example.com/workload") or a SPIFFE ID ("spiffe://example.com/workload"). A DID ("did:web:example.com") is the one exempt form, because DID methods encode their authority per-method. A bare domain is none of the three.'
    )
    .describe('Cryptographic workload identifier (SPIFFE ID, DID, or HTTPS FQDN URI). Its trust domain MUST align with the publisher segment of every entry identifier.'),
  identityType: z.string().min(1).optional()
    .describe('Hint for the identity format (e.g. "spiffe", "did", "https")'),
}).describe('Org-level trust identity attached to emitted entries');

export type ArdTrustManifestConfig = z.infer<typeof ArdTrustManifestConfigSchema>;

export const ArdConfigSchema = z.strictObject({
  // The message spells out DOMAIN, because the field name alone reads as a
  // display name and the bare regex failure says only "Invalid". An adopter's
  // first attempt here is their organisation's name, spaces and capitals
  // included, and the error has to be the thing that redirects them.
  //
  // 🚨 The charset regex alone accepted a SINGLE LABEL, so the message said
  // DOMAIN while the check did not enforce one. `publisher: com` was accepted,
  // and publisher-authority binding — the one security-relevant check in this
  // lane — reads as "the identity's host equals the publisher or is a subdomain
  // of it". Under `com`, `https://totally-unrelated.com/w` binds, because every
  // `.com` is a subdomain of `com`. `isArdPublisherDomain` adds the missing half
  // (at least one dot, no empty label) and is the SAME predicate the emitter
  // checks, so the config gate and the last gate cannot disagree.
  publisher: z.string().refine(
    isArdPublisherDomain,
    'ard.publisher must be a DOMAIN, not a display name — e.g. "example.com". Letters, digits, dots and hyphens only, with at least one dot and no empty label. It becomes the <publisher> segment of every entry URN, and the authority trustManifest.identity is bound to.',
  )
    .describe('Publisher domain, e.g. "example.com". Becomes the <publisher> segment of every entry URN and the anchor trustManifest.identity must align with.'),
  // 🚨 The charset alone admitted `.` and `..`, and collapsing those is a URL
  // resolver's defining behaviour. `namespace: ".."` under `baseUrl:
  // https://example.com/tenants/acme/catalog` emitted
  // `https://example.com/tenants/acme/<name>` at exit 0 — one level above where
  // the identifier says the resource lives, wrong in a way nothing downstream
  // reports. `isArdNameSegment` is the SAME predicate the emitter checks, so the
  // config gate and the last gate cannot disagree; a segment that merely
  // contains dots is untouched.
  namespace: z.string().refine(
    isArdNameSegment,
    'ard.namespace must be a single URN segment: letters, digits, dots, underscores and hyphens only (regex: ^[a-z0-9._-]+$), and never "." or ".." alone — a URL resolver collapses those, so every entry would advertise an address other than the one its identifier names.',
  ).optional()
    .describe('URN namespace segment between publisher and name (default: "skills" for skills, "bundles" for OKF bundles)'),
  // Optional in the SCHEMA, required in PRACTICE, and the gap is worth stating.
  // ARD requires exactly one of `url` or `data` on every entry. `data` is the
  // complete artifact document inline, and VAT has no inline document to give
  // for a skill, a marketplace or a bundle — those are directories, not JSON
  // objects. So emission without a `baseUrl` produces entries that satisfy
  // neither arm of that XOR, and fails rather than emitting something invalid.
  // Kept optional here so the failure is a legible emission error naming the
  // missing key, not a schema rejection of a config whose other ARD settings
  // are fine.
  //
  // 🚨 `.url()` answers "is this a URL", which is a different question from
  // "can entry paths RESOLVE against this". It admitted `mailto:` and it
  // admitted a query or a fragment — and a base's query and fragment do not
  // survive relative resolution, so `https://example.com/base?t=a#frag` made
  // every entry in the manifest resolve to `https://example.com/base`. Those
  // URLs address nothing and are indistinguishable from each other, which is a
  // different class from the ruled-out baseUrl-doubling case (wrong, but
  // well-formed and legible). Same predicate as the emitter's last gate.
  baseUrl: z.string().refine(
    isArdBaseUrl,
    'ard.baseUrl must be an http(s) URL with no login, no query and no fragment — e.g. "https://example.com/catalog". A login would be published in every catalogue entry. Entry paths are RESOLVED against it, and a base\'s query and fragment do not survive resolution, so every entry would resolve to the same address.',
  ).optional()
    .describe('Base URL that entry `url` values resolve against. Required in practice: ARD demands `url` XOR `data`, and VAT has no inline artifact document to emit as `data`, so emission fails without it.'),
  trustManifest: ArdTrustManifestConfigSchema.optional()
    .describe('Org-level trust identity. ARD mandates only domain binding; everything else defers to the named trust framework.'),
  // 🚨 Keyed by `<kind>:<name>` — `skill:expenses`, `okf-bundle:handbook`,
  // `marketplace:vat` — because `skills.config`, `claude.marketplaces` and
  // `okf.bundles` are INDEPENDENT key spaces and a bare name is therefore not
  // an identity. A config declaring a skill and an OKF bundle both called
  // `knowledge` had one `ard.entries.knowledge` block that reached both, and
  // the skill was published typed as an OKF bundle at exit 0. A bare name stays
  // legal for the ordinary case where it names one surface; emission REFUSES it
  // the moment it names two.
  entries: keyedRecord(z.string(), ArdEntryOverridesSchema).optional()
    .describe('Author-supplied fields, keyed by "<kind>:<name>" (e.g. "skill:expenses", "okf-bundle:handbook") or by a bare name when only one surface carries it. Everything derivable is derived and must not appear here.'),
}).describe('ARD entry emission configuration (emit, never depend — ARD is v0.91 Proposal)');

export type ArdConfig = z.infer<typeof ArdConfigSchema>;

/**
 * Complete project configuration schema.
 */
export const ProjectConfigSchema = z.strictObject({
  skills: SkillsConfigSchema.optional()
    .describe('Skills discovery and packaging configuration'),
  resources: ResourcesConfigSchema.optional()
    .describe('Resources configuration'),
  claude: ClaudeConfigSchema.optional()
    .describe('Claude-specific configuration (marketplaces, managed-settings)'),
  extents: ExtentsConfigSchema.optional()
    .describe('Closure-defined extents (zones.md §7.3), keyed by extent name'),
  test: SkillTestGlobalConfigSchema.optional()
    .describe('Global vat skill test configuration (graderModel, concurrency)'),
  okf: OkfConfigSchema.optional()
    .describe('Open Knowledge Format bundles this project publishes'),
  ard: ArdConfigSchema.optional()
    .describe('Agentic Resource Discovery emission configuration'),
}).describe('vibe-agent-toolkit project configuration');

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
