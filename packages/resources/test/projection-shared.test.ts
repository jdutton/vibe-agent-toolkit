import { describe, expect, it } from 'vitest';

import { ContentKeySchema } from '../src/content-key.js';
import * as projectionShared from '../src/schemas/projection-shared.js';
import { JsonValueSchema } from '../src/schemas/projection-shared.js';
import { testContentKey } from '../src/testing.js';

describe('the removed contract version', () => {
  it('exports no hand-bumped version constant', () => {
    // An absence pin, not decoration. `PROJECTION_SCHEMA_VERSION` reached 4 by
    // hand and nothing ever branched on it, so every bump was cost without a
    // beneficiary. The pressure to reinstate one arrives with a STORED
    // projection, and the answer is a derived digest of the row schemas' shape
    // (`projectionShapeDigest()`) — not this constant back. That is why the guard names the shape rather than the
    // symbol: `PROJECTION_SCHEMA_VERSION_2` would pass a symbol-only check.
    const versionish = Object.keys(projectionShared).filter((name) => /VERSION|REVISION/u.test(name));

    expect(versionish).toStrictEqual([]);
  });
});

// A condition row's severity is the ONE shared vocabulary from
// `@vibe-agent-toolkit/schema` (`SeveritySchema`: error | warning | info, never
// `ignore`); its acceptance and refusal are pinned in that package's
// `report.test.ts`, once, for every lane that reads it.

describe('ContentKeySchema', () => {
  it('accepts a well-formed key', () => {
    expect(ContentKeySchema.safeParse(testContentKey('markdown', '0')).success).toBe(true);
  });

  it('rejects a malformed key', () => {
    expect(ContentKeySchema.safeParse('not-a-key').success).toBe(false);
  });
});

describe('JsonValueSchema', () => {
  it.each([
    ['a string', 'accepted'],
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
    // The exact shape that broke the kb-graph prototype's flat-string frontmatter
    // cache (docs/architecture/resource-projection.md §2): a block-style YAML list.
    ['a flat array', ['a.md', 'b.md']],
    // The exact shape whose nested key clobbered a top-level key of the same
    // name in that prototype: `model: { status: modeled }` next to a top-level
    // `status`.
    ['a nested object', { status: 'modeled' }],
    ['a mixed nested structure', { sources: ['a.md', 'b.md'], model: { status: 'modeled' } }],
  ])('accepts %s', (_label, value) => {
    expect(JsonValueSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    ['at the top', '{"__proto__": {"a": 1}}', ['__proto__']],
    ['inside a list in an object', '{"a": [{"__proto__": 1}]}', ['a', 0, '__proto__']],
  ])('refuses a `__proto__` key %s, saying which key and why', (_where, json, path) => {
    // A record drops the key without a word, so the caller's payload would arrive with part of it gone.
    expect(JsonValueSchema.safeParse(JSON.parse(json)).error?.issues).toMatchObject([{ path, message: expect.stringContaining('`__proto__` cannot be used as a key') }]);
  });

  it('rejects a function', () => {
    expect(JsonValueSchema.safeParse(() => 'nope').success).toBe(false);
  });

  it('rejects undefined', () => {
    expect(JsonValueSchema.safeParse(undefined).success).toBe(false);
  });
});
