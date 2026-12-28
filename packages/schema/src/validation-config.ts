import { z } from 'zod';

import { recordKeyMessage } from './adopter-values.js';
import { escapeRegExpLiteral } from './regexp-escape.js';
import { FindingCodeSchema, IssueSeveritySchema, RefusalCodeSchema, type FindingCode, type IssueSeverity } from './validation-codes.js';
import { CUSTOM_CHECK_CODE_PATTERN_SOURCE, type CustomCheckCode } from './validation-issue.js';


export const AllowEntrySchema = z.strictObject({
  paths: z.array(z.string().min(1)).min(1).default(['**/*']),
  reason: z.string().min(1),
  expires: z.string().optional(),
});
export type AllowEntry = z.infer<typeof AllowEntrySchema>;

/**
 * Written out rather than inferred, and the schema below is annotated with it.
 *
 * `z.record(IssueCodeSchema, …)` inlines the ENTIRE code-name union into the
 * inferred type — twice, once per field. Every downstream `.d.ts` that mentions
 * this schema then carries both copies verbatim: `project-config.d.ts` emitted
 * two ~2.5 KB single-line types for it. Past a certain width TypeScript's
 * declaration printer starts attaching leading JSDoc to the wrong node and emits
 * syntactically invalid `.d.ts` — observed as
 * `paths: z.ZodDefault /** …a comment from an unrelated declaration… *\/<z.ZodArray<…>>;`,
 * which then fails every package that consumes it (1341 errors from one file).
 *
 * Adding two codes was enough to cross that line, so the inlining is the defect,
 * not the codes. Annotating collapses both copies to a named `IssueCode`
 * reference, which keeps the emitted declarations small no matter how long the
 * registry grows — and stops the next person who adds a code from hitting this.
 *
 * Runtime behaviour is unchanged: the value is still the same strict `ZodObject`,
 * so `safeParse` still rejects unknown codes and unknown top-level keys, and
 * `toJsonSchema` still walks the real schema when generating
 * `schemas/validation-config.json`.
 */
// The explicit `| undefined` is required by `exactOptionalPropertyTypes`, which
// this repo enables: Zod infers an optional field as `T | undefined`, and without
// the union the annotation is narrower than the schema it describes.
//
// Keyed by `FindingCode`, not every registered code: a refusal-kind code (the
// run could not do its job) is never a config key — see `severityKeyRefusal`.
export interface ValidationConfig {
  severity?: Partial<Record<FindingCode | CustomCheckCode, IssueSeverity>> | undefined;
  allow?: Partial<Record<FindingCode, AllowEntry[]>> | undefined;
}

/**
 * The key space of `validation.severity`: every shipped FINDING-kind registry
 * code, **plus** the `CUSTOM:<name>` namespace `resources.checks` mints. A
 * refusal-kind code is not in it: a refusal reports that the run could not do
 * its job, and that has no legitimate `ignore`.
 *
 * ## Why this is not the enum, and not a bare `z.string()` either
 *
 * The enum alone refuses `CUSTOM:my-check`: Zod parses record KEYS through the
 * key schema, so an adopter downgrading an inherited check would fail
 * `loadConfig`, which every config-reading command calls.
 *
 * `z.string()` would fix that and give back a worse thing: enumerating the
 * registry codes is why a misspelled one (`LNIK_OUTSIDE_PROJECT`) is refused
 * instead of silently overriding nothing. So the accept set widens by exactly
 * one closed namespace — {@link CUSTOM_CHECK_CODE_PATTERN_SOURCE}, the rule that
 * lives beside the minter, is the only thing that decides membership in it.
 *
 * ## Why one PATTERN and not a `z.union([enum, custom])`
 *
 * One `z.string().regex(...)` over an alternation of the registry codes and the
 * `CUSTOM:` namespace is one constraint a reader of the emitted JSON Schema can
 * check a key against, and `test/emitted-json-schemas.test.ts` holds the two
 * contracts to it. The alternation is composed from `FindingCodeSchema.options`, so
 * a new finding code joins it with no human action — and a new refusal code
 * stays out of it with none either.
 *
 * The cost, stated plainly: `propertyNames` is now a `pattern` rather than an
 * `enum`, so an editor can flag a bad key but cannot complete a good one.
 *
 * ⚠️ `ValidationConfigSchema` is mounted at `resources.validation` **and** at
 * `skills.config.<name>.validation`, so a `CUSTOM:` key parses under the skills
 * mount too, where no check runs and it does nothing. Accepted rather than
 * split: one key space with an inert corner is a smaller lie than two schemas
 * that can disagree about what a code is, and the field name there names a skill
 * the adopter is already looking at.
 */
/**
 * A key shaped like a shipped registry code — `SCREAMING_SNAKE_CASE`.
 *
 * Derived from the SHAPE rather than listed, so it cannot fall behind the
 * registry or behind `NonOverridableCode`. It exists only to tell refusals
 * apart in the MESSAGE; membership decisions still belong to `FindingCodeSchema`
 * and {@link CUSTOM_CHECK_CODE_PATTERN_SOURCE}.
 */
const REGISTRY_SHAPED_KEY = /^[A-Z][\dA-Z_]*$/;

/**
 * Explain a `severity` key this schema will not take.
 *
 * 🪤 **Two refusals, told apart.** A registry-shaped key that is not accepted
 * is a typo or a code that is deliberately unsilenceable — never a misspelled
 * *custom* key, which is what one shared sentence about `CUSTOM:` told an
 * adopter who had written `RESOURCE_CHECK_BROKEN: ignore`.
 *
 * ⛔ **It does not claim the `CUSTOM:` name must be DECLARED.** Nothing here can
 * enforce that (this schema cannot see `resources.checks`); an undeclared
 * override is a run-time WARNING in `vat resources check`
 * (`warnUndeclaredOverrides`). A message must not promise a guard that does
 * not exist.
 *
 * @param code - The rejected key
 * @returns What to tell the adopter
 */
function severityKeyRefusal(code: string): string {
  if (RefusalCodeSchema.safeParse(code).success) {
    return `\`${code}\` is a refusal code: it reports that a run could not do its job — for`
      + ' `RESOURCE_CHECK_BROKEN`, that a declared check STOPPED RUNNING — and a refusal is'
      + ' unsilenceable by construction, so it is never a `validation.severity` or'
      + ' `validation.allow` key. You can downgrade or ignore a check with `CUSTOM:<its-name>`;'
      + ' you cannot downgrade the news that it stopped checking.';
  }
  if (REGISTRY_SHAPED_KEY.test(code)) {
    return `\`${code}\` is not a severity key this config accepts. Either it is a misspelled`
      + ' registry code, or it is one of the codes deliberately kept outside the override'
      + ' framework (docs/validation-codes.md, "Codes outside the overridable framework").'
      + ' You can downgrade or ignore a check with `CUSTOM:<its-name>`.';
  }
  return 'a custom severity key must be spelled `CUSTOM:<name>`, where `<name>` is a check\'s key'
    + ' under resources.checks';
}

/**
 * The accept set, as one pattern: every registry code, or a `CUSTOM:` name.
 *
 * Derived on both halves — the codes from the registry enum, the namespace from
 * its definition site — so neither half can fall behind what it describes.
 */
// eslint-disable-next-line security/detect-non-literal-regexp -- composed from the registry's own code names and a module constant; no input reaches it
const SEVERITY_KEY_PATTERN = new RegExp(
  `^(?:${[
    ...FindingCodeSchema.options.map((code) => escapeRegExpLiteral(code)),
    CUSTOM_CHECK_CODE_PATTERN_SOURCE,
  ].join('|')})$`,
);

/**
 * 🪤 The tailored refusal is a function of the key, not one static string: the two
 * refusals {@link severityKeyRefusal} exists to tell apart would otherwise collapse
 * back into one — the thing that "sent half the readers to the wrong place".
 */
export const SeverityOverrideCodeSchema = z.string()
  .regex(SEVERITY_KEY_PATTERN, { error: (issue) => severityKeyRefusal(String(issue.input)) });

/** Explain an `allow` key this schema will not take. */
function allowKeyRefusal(code: string): string {
  return RefusalCodeSchema.safeParse(code).success
    ? severityKeyRefusal(code)
    : `\`${code}\` is not a finding code, so it cannot be a \`validation.allow\` key:`
      + ' check its spelling against docs/validation-codes.md.';
}

/**
 * The key space of `validation.allow`: the finding codes.
 *
 * 🪤 A refined string rather than the enum itself. A record keyed by an enum reports a key it
 * does not have as `unrecognized_keys`, the one issue `parseConfigAllowingUnknownKeys`
 * (`resources/src/config-issues.ts`) downgrades to a warning: a misspelled code would drop the
 * exemption and load. A refused KEY is `invalid_key`, which refuses the config.
 */
const AllowCodeSchema = z.string()
  .refine((code) => FindingCodeSchema.safeParse(code).success, { error: (issue) => allowKeyRefusal(String(issue.input)) })
  .meta({ enum: [...FindingCodeSchema.options] });

// The `unknown` INPUT parameter is deliberate: this validates a `validation:` block parsed out
// of a YAML file, and a narrower type would only let a caller skip the check.
export const ValidationConfigSchema: z.ZodType<ValidationConfig, unknown> = z.strictObject({
  severity: z.record(SeverityOverrideCodeSchema, IssueSeveritySchema, { error: recordKeyMessage }).optional(),
  // 🔑 `allow` stays keyed by the REGISTRY enum, and the asymmetry with
  // `severity` above is the decision, not an oversight. `severity` reaches a
  // `CUSTOM:` check's findings for real: `resolveFindings` resolves a
  // non-registry code's override. A `CUSTOM:` check's finding is located at
  // whatever its SQL selected, never a path an allow glob is written against,
  // so a `CUSTOM:` allow entry would parse and exempt nothing the adopter
  // meant — a loud config error is the honest answer.
  // Finding codes only, like `severity`: a refusal cannot be waived per path.
  allow: z.record(AllowCodeSchema, z.array(AllowEntrySchema), { error: recordKeyMessage }).optional(),
});
