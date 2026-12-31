/**
 * `storedRowBytes`: the logical bytes of one stored row, the unit both stored tiers' byte budgets
 * are kept in. Measured over the values a backend binds (after its encoder), so a row read back
 * measures what the row written measured. And the bookkeeping declaration: one ledger per tier.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { rowSetIdOf } from '../src/projection/row-set-id.js';
import { STORE_BOOKKEEPING_TABLES, rowSetKeyRowBytes, storedRowBytes } from '../src/projection/store-bookkeeping.js';
import { testKeyed } from '../src/testing/test-content-key.js';

describe('storedRowBytes', () => {
  it('counts a string by its UTF-8 bytes, not its code units', () => {
    // 'é' is one code unit and two UTF-8 bytes; '😀' is two code units and four bytes.
    expect(storedRowBytes(['abc'])).toBe(3);
    expect(storedRowBytes(['é'])).toBe(2);
    expect(storedRowBytes(['😀'])).toBe(4);
  });

  it('counts a number and a bigint as eight bytes and null as none', () => {
    expect(storedRowBytes([0])).toBe(8);
    expect(storedRowBytes([1.5])).toBe(8);
    expect(storedRowBytes([2n ** 70n])).toBe(8);
    expect(storedRowBytes([null])).toBe(0);
  });

  it('counts a byte array by its length', () => {
    expect(storedRowBytes([new Uint8Array(5)])).toBe(5);
  });

  it('sums every value of the row', () => {
    expect(storedRowBytes(['ab', 1, null, 'é', new Uint8Array(3)])).toBe(2 + 8 + 0 + 2 + 3);
    expect(storedRowBytes([])).toBe(0);
  });
});

describe('rowSetKeyRowBytes', () => {
  const { rowSetKeys } = STORE_BOOKKEEPING_TABLES;
  const { columns } = rowSetKeys;
  const [ID, STAMP] = [rowSetIdOf(testKeyed('a', 'none').key, 'data', 'json'), '2026-01-01T00:00:00.000Z'];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts every column the ledger declares, one added later included', () => {
    const bytes = rowSetKeyRowBytes(ID, STAMP);
    expect(bytes).toBe(storedRowBytes([1, 2, ID.contentKey, ID.variant, STAMP, 3]));
    vi.spyOn(rowSetKeys, 'columns', 'get').mockReturnValue([...columns, { name: 'later', type: 'INTEGER' }]);
    expect(rowSetKeyRowBytes(ID, STAMP)).toBe(bytes + 8);
  });

  it('refuses a text column it has no value for', () => {
    vi.spyOn(rowSetKeys, 'columns', 'get').mockReturnValue([...columns, { name: 'later', type: 'TEXT' }]);
    expect(() => rowSetKeyRowBytes(ID, STAMP)).toThrow(/"later"/u);
  });
});

describe('STORE_BOOKKEEPING_TABLES', () => {
  it('declares the blob ledger, numbered by SQLite and unique by content key', () => {
    expect(STORE_BOOKKEEPING_TABLES.blobKeys).toStrictEqual({
      name: 'blob_keys',
      columns: [
        { name: 'blobId', type: 'INTEGER' },
        { name: 'contentKey', type: 'TEXT' },
        { name: 'writtenAt', type: 'TEXT' },
        { name: 'bytes', type: 'INTEGER' },
      ],
      primaryKey: ['blobId'],
      autoIncrement: true,
      unique: ['contentKey'],
    });
  });

  it('declares the instances apart from the row-set ledger, one row for each whole set of an instance\'s fields', () => {
    expect(STORE_BOOKKEEPING_TABLES.rowSetInstances).toStrictEqual({
      name: 'row_set_instances',
      columns: [
        { name: 'instanceId', type: 'INTEGER' },
        { name: 'instance', type: 'TEXT' },
        { name: 'parametersDigest', type: 'TEXT' },
        { name: 'codeDigest', type: 'TEXT' },
        { name: 'tablesDigest', type: 'TEXT' },
        { name: 'runtimeDigest', type: 'TEXT' },
        { name: 'mapsBelowDigest', type: 'TEXT' },
      ],
      primaryKey: ['instanceId'],
      autoIncrement: true,
      unique: ['instance', 'parametersDigest', 'codeDigest', 'tablesDigest', 'runtimeDigest', 'mapsBelowDigest'],
    });
  });

  it('declares the row-set ledger, numbered by SQLite and unique by its instance\'s number and the rest of a row-set id', () => {
    expect(STORE_BOOKKEEPING_TABLES.rowSetKeys).toStrictEqual({
      name: 'row_set_keys',
      columns: [
        { name: 'rowSetId', type: 'INTEGER' },
        { name: 'instanceId', type: 'INTEGER' },
        { name: 'contentKey', type: 'TEXT' },
        { name: 'variant', type: 'TEXT' },
        { name: 'writtenAt', type: 'TEXT' },
        { name: 'bytes', type: 'INTEGER' },
      ],
      primaryKey: ['rowSetId'],
      autoIncrement: true,
      unique: ['instanceId', 'contentKey', 'variant'],
    });
  });

  it('declares the reduce ledger with its lookup index, and its documents apart from it', () => {
    expect(STORE_BOOKKEEPING_TABLES.reduceKeys).toStrictEqual({
      name: 'reduce_keys',
      columns: [
        { name: 'reduceKey', type: 'TEXT' },
        { name: 'reduce', type: 'TEXT' },
        { name: 'subject', type: 'TEXT' },
        { name: 'anchor', type: 'TEXT' },
        { name: 'writtenAt', type: 'TEXT' },
        { name: 'bytes', type: 'INTEGER' },
      ],
      primaryKey: ['reduceKey'],
      autoIncrement: false,
      unique: [],
      indexes: [['reduce', 'subject', 'anchor', 'writtenAt']],
    });
    expect(STORE_BOOKKEEPING_TABLES.reduceDocuments).toStrictEqual({
      name: 'reduce_documents',
      columns: ['reduceKey', 'calls', 'document'].map((name) => ({ name, type: 'TEXT' })),
      primaryKey: ['reduceKey'],
      autoIncrement: false,
      unique: [],
    });
  });

  it('holds exactly the ledgers, the extent groups and the reduce documents', () => {
    expect(Object.keys(STORE_BOOKKEEPING_TABLES)).toStrictEqual(['extents', 'extentGroups', 'extentTreeGroups', 'blobKeys', 'rowSetInstances', 'rowSetKeys', 'reduceKeys', 'reduceDocuments']);
  });
});
