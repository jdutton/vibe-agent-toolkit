import { describe, expect, it } from 'vitest';

import { AllowEntrySchema, ValidationConfigSchema } from '../src/validation-config.js';
import {
  CUSTOM_CHECK_CODE_PREFIX,
  customCheckCode,
  isCustomCheckCode,
} from '../src/validation-issue.js';

describe('ValidationConfigSchema', () => {
  it('parses a minimal severity-only config', () => {
    const result = ValidationConfigSchema.safeParse({ severity: { LINK_DROPPED_BY_DEPTH: 'error' } });
    expect(result.success).toBe(true);
  });

  it('rejects an unknown severity value', () => {
    const result = ValidationConfigSchema.safeParse({ severity: { LINK_DROPPED_BY_DEPTH: 'fatal' } });
    expect(result.success).toBe(false);
  });

  it('requires reason on allow entries', () => {
    const result = ValidationConfigSchema.safeParse({
      allow: { LINK_DROPPED_BY_DEPTH: [{ paths: ['docs/**'] }] },
    });
    expect(result.success).toBe(false);
  });

  it('allows an entry with reason and optional expires', () => {
    const result = ValidationConfigSchema.safeParse({
      allow: {
        LINK_DROPPED_BY_DEPTH: [{ paths: ['docs/**'], reason: 'ok', expires: '2026-09-30' }],
      },
    });
    expect(result.success).toBe(true);
  });

  it('is strict — rejects unknown top-level fields', () => {
    const result = ValidationConfigSchema.safeParse({
      severity: {},
      extra: 'not allowed',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown severity code key', () => {
    const r = ValidationConfigSchema.safeParse({ severity: { LNIK_OUTSIDE_PROJECT: 'ignore' } });
    expect(r.success).toBe(false);
  });
  it("accepts 'info' as an override value", () => {
    const r = ValidationConfigSchema.safeParse({ severity: { SKILL_TIME_SENSITIVE_CONTENT: 'info' } });
    expect(r.success).toBe(true);
  });
});

describe('ValidationConfigSchema — no thresholds surface', () => {
  // VAT ships no numeric knob any more: the always-loaded context BUDGET was the
  // only one, and it is gone with the verdict it moved. The outer object is
  // `.strict()`, so a config still carrying the retired key is a loud error
  // rather than a value that silently does nothing — which is what an adopter
  // needs to be told when the surface it configured no longer exists.
  it('rejects a thresholds block, so a retired knob cannot look like it still applies', () => {
    const result = ValidationConfigSchema.safeParse({
      thresholds: { alwaysLoadedContextTokens: 12_000 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects even an empty thresholds block', () => {
    expect(ValidationConfigSchema.safeParse({ thresholds: {} }).success).toBe(false);
  });

  it('parses a config with no thresholds key at all', () => {
    const result = ValidationConfigSchema.safeParse({ severity: {} });
    expect(result.success).toBe(true);
  });
});

// Proves the new code actually reached IssueCodeSchema: `severity` and `allow`
// are keyed by the registry enum, so a config naming a code the registry does not
// hold is rejected. If CLAUDE_RULE_GLOB_INERT were missing from
// CODE_REGISTRY these two would fail exactly like the LNIK_ typo test above.
describe('ValidationConfigSchema — CLAUDE_RULE_GLOB_INERT is an overridable code', () => {
  it('accepts a severity override for CLAUDE_RULE_GLOB_INERT', () => {
    const result = ValidationConfigSchema.safeParse({
      severity: { CLAUDE_RULE_GLOB_INERT: 'ignore' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts an allow entry keyed by CLAUDE_RULE_GLOB_INERT', () => {
    const result = ValidationConfigSchema.safeParse({
      allow: {
        CLAUDE_RULE_GLOB_INERT: [
          { paths: ['docs/**'], reason: 'the generated tree is scoped by a glob written ahead of it' },
        ],
      },
    });
    expect(result.success).toBe(true);
  });
});

describe('ValidationConfigSchema — the two new projection codes are overridable', () => {
  it.each(['CLAUDE_RULE_FRONTMATTER_INVALID', 'EXTENT_SYMLINK_NOT_REALIZED'])(
    'accepts a severity override for %s',
    (code) => {
      expect(ValidationConfigSchema.safeParse({ severity: { [code]: 'ignore' } }).success).toBe(true);
    },
  );
});

describe('AllowEntrySchema', () => {
  it('defaults paths to ["**/*"] when omitted', () => {
    const result = AllowEntrySchema.safeParse({ reason: 'whole-skill concern' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.paths).toEqual(['**/*']);
    }
  });

  it('preserves explicit paths when provided', () => {
    const result = AllowEntrySchema.safeParse({ paths: ['docs/**'], reason: 'explicit scope' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.paths).toEqual(['docs/**']);
    }
  });
});

/**
 * The `CUSTOM:<name>` override namespace.
 *
 * ⚠️ This is the class of defect where FOLLOWING OUR OWN DOCUMENTATION bricked
 * every command. `vat resources check`'s help text, the `resources.checks`
 * schema description and `sql-checks.ts`'s header all told adopters that
 * `resources.validation.severity` could downgrade or ignore an inherited check
 * — and the key schema was the closed registry enum, so a config containing
 * exactly what was prescribed failed `ProjectConfigSchema` outright. That does
 * not fail `vat resources check`; it fails `loadConfigCached`, so EVERY vat
 * command exited 2 with a dump of the whole registry enum.
 *
 * Both directions are pinned below. A one-sided guard here would be worse than
 * none: accepting `CUSTOM:` by loosening the key to `z.string()` would also
 * accept every misspelled registry code, which is the typo class the enum was
 * closed to catch.
 */
/**
 * What the schema said about one bad severity key.
 *
 * Module scope rather than inside its `describe`: a test-scoped helper is a lint
 * error here (`local/no-test-scoped-functions`, SonarQube S1515).
 *
 * @param key - The key to submit
 * @returns The serialized issues, so a test can assert on the wording
 */
function refusalFor(key: string): string {
  const result = ValidationConfigSchema.safeParse({ severity: { [key]: 'ignore' } });
  expect(result.success).toBe(false);
  return result.success ? '' : JSON.stringify(result.error.issues);
}

describe('ValidationConfigSchema — the CUSTOM: override namespace', () => {
  it('accepts a severity override keyed by a custom check code', () => {
    const result = ValidationConfigSchema.safeParse({
      severity: { [customCheckCode('my-check')]: 'ignore' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts a custom key alongside registry keys in one map', () => {
    // The realistic config. A map that mixes the two is what an adopter with
    // both shipped-code opinions and their own checks actually writes, and a
    // union key schema that only worked in a map of one kind would be useless.
    const result = ValidationConfigSchema.safeParse({
      severity: {
        LINK_DROPPED_BY_DEPTH: 'error',
        [customCheckCode('orphan-skills')]: 'warning',
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts every check name the checks record admits, dots and spaces included', () => {
    // `resources.checks` is `z.record(z.string(), …)`, so a check key is any
    // non-empty string. The override key space must be at least as wide, or a
    // legitimately-named check becomes un-overridable — a config the adopter
    // cannot write to silence a rule they were told they could silence.
    for (const name of ['a', 'orphan-skills', 'skills.orphans', 'no txt files', 'CUSTOM:nested']) {
      const result = ValidationConfigSchema.safeParse({
        severity: { [customCheckCode(name)]: 'ignore' },
      });
      expect(result.success, `check name ${JSON.stringify(name)} was rejected`).toBe(true);
    }
  });

  it.each([
    ['the bare prefix with no check name', 'CUSTOM:'],
    ['the wrong case', 'custom:my-check'],
    ['the prefix without its colon', 'CUSTOMmy-check'],
    ['the prefix alone', 'CUSTOM'],
    ['a misspelled registry code', 'LNIK_OUTSIDE_PROJECT'],
    ['a registry code with a custom-looking suffix', 'LINK_DROPPED_BY_DEPTH:extra'],
  ])('still rejects %s as a severity key', (_label, key) => {
    const result = ValidationConfigSchema.safeParse({ severity: { [key]: 'ignore' } });
    expect(result.success).toBe(false);
  });

  // `vat skills build` / `vat skills package` / `vat verify` / `vat skill test run` / `vat doctor` / `vat rag index` / `vat corpus scan` decide these codes' severity themselves; an override would parse and do nothing.
  it.each(['SKILL_BUILD_TARGET_NOT_BUILDABLE', 'SKILL_PACKAGING_FAILED', 'SKILL_PACKAGE_TOO_LARGE', 'FILES_CONFIG_DEST_MISSING', 'SKILL_TEST_EVAL_FAILED', 'DOCTOR_CHECK_FAILED', 'DOCTOR_CHECK_WARNED', 'RAG_DOCUMENT_INDEX_FAILED', 'RAG_METADATA_NOT_STORED', 'CORPUS_ENTRY_INCOMPLETE'])(
    'rejects the non-overridable packaging code %s as a severity or allow key',
    (code) => {
      // Control: the same shapes parse for an overridable code, so a refusal below is about the key.
      expect(ValidationConfigSchema.safeParse({ allow: { LINK_DROPPED_BY_DEPTH: [{ paths: ['**'], reason: 'x' }] } }).success).toBe(true);
      expect(ValidationConfigSchema.safeParse({ severity: { [code]: 'ignore' } }).success).toBe(false);
      expect(ValidationConfigSchema.safeParse({ allow: { [code]: [{ paths: ['**'], reason: 'x' }] } }).success).toBe(false);
    },
  );

  /**
   * The refusal MESSAGE, which used to send half its readers to the wrong place.
   *
   * One sentence answered every rejected key: *"a custom severity key must be
   * `CUSTOM:<name>`, naming a check declared under resources.checks"*. Two
   * things were wrong with it, and both are pinned below.
   */
  describe('the refusal message', () => {
    it('tells a NON-OVERRIDABLE code apart from a misspelled custom key', () => {
      // 🔑 An adopter who writes `RESOURCE_CHECK_BROKEN: ignore` has read three
      // docs describing that code at length. Telling them they misspelled a
      // CUSTOM key is not what happened and not what to do about it.
      const message = refusalFor('RESOURCE_CHECK_BROKEN');

      expect(message).toContain('RESOURCE_CHECK_BROKEN');
      expect(message).toContain('unsilenceable');
      // And it still points at the thing they CAN override.
      expect(message).toContain('CUSTOM:');
    });

    it('gives a registry-SHAPED typo the same reading, since the two are indistinguishable', () => {
      // `LNIK_OUTSIDE_PROJECT` and `RESOURCE_CHECK_BROKEN` are the same fact to
      // this schema — a SCREAMING_SNAKE key not in the registry — so one message
      // has to carry both readings rather than guessing.
      expect(refusalFor('LNIK_OUTSIDE_PROJECT')).toContain('misspelled registry code');
    });

    it('does NOT claim the custom name must be declared, because nothing enforces that', () => {
      // 🚨 The message used to end "naming a check declared under
      // resources.checks" and no code checked it: `isCustomCheckCode` tests the
      // prefix and nothing else, so `CUSTOM:not-a-real-check` parsed, overrode
      // nothing, and said nothing. An adopter who believes a stale override
      // would be refused stops looking for one. The guard is a run-time warning
      // in `vat resources check` now; the message must not promise it here.
      expect(refusalFor('custom:wrong-case')).not.toContain('declared under');
    });

    it('still accepts a CUSTOM: key naming no declared check — this schema cannot see them', () => {
      // The counterpart of the test above, stated as behaviour rather than as
      // wording: this schema has no access to `resources.checks`, so refusing
      // here is not available. `warnUndeclaredOverrides` is where it is caught.
      const result = ValidationConfigSchema.safeParse({
        severity: { [customCheckCode('a-check-that-does-not-exist')]: 'ignore' },
      });
      expect(result.success).toBe(true);
    });
  });

  it('rejects a custom key under `allow`, because the allow filter would ignore it', () => {
    // 🔑 A deliberate ASYMMETRY, not an oversight. `severity` reaches a check's
    // findings through `resolveFindings`, which resolves a non-registry code's
    // override. `allow` does not: a `CUSTOM:` check's finding is located at
    // whatever its SQL selected, never a path an allow glob is written against,
    // so a `CUSTOM:` allow entry would parse and exempt nothing the adopter
    // meant — they would believe a path was exempted when every finding under
    // it still failed their build.
    //
    // A loud config error is the honest answer, and this pins that the widening
    // above did not leak into the field where it would be inert.
    const result = ValidationConfigSchema.safeParse({
      allow: { [customCheckCode('my-check')]: [{ paths: ['docs/**'], reason: 'legacy tree' }] },
    });
    expect(result.success).toBe(false);
  });
});

describe('customCheckCode', () => {
  it('is the ONE definition of the custom code shape', () => {
    // The minter and the acceptor must agree by construction, not by two
    // regexes that happen to match today. `isCustomCheckCode` is what the key
    // schema above refines with, so this is the whole agreement.
    expect(customCheckCode('my-check')).toBe('CUSTOM:my-check');
    expect(isCustomCheckCode(customCheckCode('my-check'))).toBe(true);
    expect(isCustomCheckCode(CUSTOM_CHECK_CODE_PREFIX)).toBe(false);
  });
});

describe('ValidationConfigSchema — refusal codes are not config keys', () => {
  // 🔑 A refusal says a run could not do its job. It has no legitimate
  // `ignore` and no path to waive, so it is refused under BOTH maps — and the
  // severity refusal still names the code as deliberately non-overridable.
  it.each(['RESOURCE_CHECK_BROKEN', 'RESOURCE_CHECK_EXAMINED_NOTHING', 'INTERNAL_ERROR'])(
    'refuses a refusal code as a severity key and as an allow key (%s)',
    (code) => {
      const message = refusalFor(code);
      expect(message).toContain(code);
      expect(message).toContain('refusal');
      const allow = ValidationConfigSchema.safeParse({ allow: { [code]: [{ reason: 'no' }] } });
      expect(allow.success).toBe(false);
    },
  );

  it('still parses a finding code under both maps', () => {
    const result = ValidationConfigSchema.safeParse({
      severity: { LINK_MISSING_TARGET: 'warning' },
      allow: { LINK_MISSING_TARGET: [{ reason: 'positive control' }] },
    });
    expect(result.success).toBe(true);
  });

  it.each(['my-check', 'INTERNAL_ERROR', 'RESOURCE_CHECK_BROKEN'])(
    'still parses the severity key CUSTOM:%s — a refusal-code guard must not reach the custom namespace',
    (name) => {
      // The CUSTOM: positive control for this block's refusals: a check NAMED
      // after a refusal code is the adopter's own and is overridable, so a guard
      // matching the code by substring or suffix would wrongly refuse it here.
      const result = ValidationConfigSchema.safeParse({ severity: { [customCheckCode(name)]: 'ignore' } });
      expect(result.success).toBe(true);
    },
  );
});
