/**
 * The stored form of a data-schema verdict: exactly the verdicts the bytes decide, read back strict,
 * so a document this build would not have written serves nothing. Pure schema checks, no I/O.
 */
import { describe, expect, it } from 'vitest';

import type { RowSetVerdict } from '../src/collection-data-validation.js';
import { RENDERED_PARAM_NAMES } from '../src/schema-error-message.js';
import { schemaShapeSource } from '../src/schemas/parse-facts.js';
import { StoredDataVerdictSchema } from '../src/schemas/stored-data-verdict.js';

/** One verdict of each kind the bytes decide. */
const STORABLE: ReadonlyArray<readonly [string, RowSetVerdict]> = [
  ['a zero-error check', { kind: 'checked', documents: 1, errors: [] }],
  [
    'a check with errors',
    {
      kind: 'checked',
      documents: 2,
      errors: [
        { doc: 1, keyword: 'required', instancePath: '/a', params: { missingProperty: 'b' }, line: 4 },
        { doc: 0, keyword: 'propertyNames', instancePath: '', params: { propertyName: 'X' }, propertyName: 'X', line: 2 },
        { doc: 0, keyword: 'contains', instancePath: '/l', params: {}, line: 3 },
      ],
    },
  ],
  ['a malformed file', { kind: 'unvalidated', reason: { kind: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 3, column: 7 }, cause: 'malformed' } }],
  ['an unplaced malformed file', { kind: 'unvalidated', reason: { kind: 'defective', code: 'BLOB_NOT_TEXT', cause: 'malformed' } }],
  ['a duplicate key', { kind: 'unvalidated', reason: { kind: 'duplicate-key', at: { line: 2, column: 1 } } }],
  ['indistinct keys', { kind: 'unvalidated', reason: { kind: 'indistinct-keys', at: { line: 2, column: 1 } } }],
];

/** Documents a strict read refuses: each differs from a storable one by one thing. */
const REFUSED: ReadonlyArray<readonly [string, unknown]> = [
  ['an extra top-level key', { kind: 'checked', documents: 1, errors: [], extra: 1 }],
  ['an extra key in an error', { kind: 'checked', documents: 1, errors: [{ doc: 0, keyword: 'type', instancePath: '', params: { type: 'object' }, line: 1, message: 'x' }] }],
  ['a param no message renders', { kind: 'checked', documents: 1, errors: [{ doc: 0, keyword: 'contains', instancePath: '', params: { minContains: 1 }, line: 1 }] }],
  ['an extra key in a reason', { kind: 'unvalidated', reason: { kind: 'duplicate-key', at: { line: 2, column: 1 }, extra: true } }],
  ['an unknown pair code', { kind: 'unvalidated', reason: { kind: 'defective', code: 'NOT_A_CODE', cause: 'malformed' } }],
  ['a refused state', { kind: 'unvalidated', reason: { kind: 'refused', code: 'PARSE_WORKER_DIED', cause: 'worker-died' } }],
  ...(['bytes-cap', 'time-cap', 'memory-cap', 'changed', 'worker-died', 'held-cap', 'fs'] as const).map((cause) => [
    `a defect the run decided (${cause})`,
    { kind: 'unvalidated', reason: { kind: 'defective', code: 'PARSE_LIMIT_EXCEEDED', cause } },
  ] as const),
  ['a filesystem fault', { kind: 'unvalidated', reason: { kind: 'defective', code: 'BLOB_UNREADABLE', fault: 'refused', cause: 'fs' } }],
  ['a routing reason', { kind: 'unvalidated', reason: { kind: 'excluded' } }],
  ['an unadmitted path', { kind: 'unvalidated', reason: { kind: 'symlink' } }],
];

describe('StoredDataVerdictSchema', () => {
  it.each(STORABLE)('reads back %s equal to the verdict', (_, verdict) => {
    // Through the text the store keeps: a JSON round trip, not a clone.
    const stored = JSON.stringify(verdict);
    expect(StoredDataVerdictSchema.parse(JSON.parse(stored))).toStrictEqual(verdict);
  });

  it.each(REFUSED)('refuses %s', (_, document) => {
    expect(StoredDataVerdictSchema.safeParse(document).success).toBe(false);
  });

  it('admits every param a message renders', () => {
    const params = Object.fromEntries(RENDERED_PARAM_NAMES.map((name) => [name, 1]));
    const document = { kind: 'checked', documents: 1, errors: [{ doc: 0, keyword: 'k', instancePath: '', params, line: 1 }] };
    expect(StoredDataVerdictSchema.safeParse(document).success).toBe(true);
  });

  // The store's shape digest reads this shape: a param added to the renderer's table must move it,
  // so the nested params schema has to show through the read-back transform, name by name.
  it('shows every rendered param in the shape the store digests', () => {
    const shape = JSON.parse(schemaShapeSource(StoredDataVerdictSchema)) as unknown;
    const paramsOf = (node: unknown): string[] => {
      if (typeof node !== 'object' || node === null) return [];
      const { params, ...rest } = node as { params?: { properties?: Record<string, unknown> } };
      return [...Object.keys(params?.properties ?? {}), ...Object.values(rest).flatMap(paramsOf)];
    };
    expect(new Set(paramsOf(shape))).toEqual(new Set(RENDERED_PARAM_NAMES));
  });
});
