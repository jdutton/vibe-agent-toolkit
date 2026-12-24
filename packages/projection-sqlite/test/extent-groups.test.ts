/** What a group of stored extent rows is named by: every value, its type and its bounds. */

import { describe, expect, it } from 'vitest';

import { groupDigest } from '../src/extent-groups.js';

const TABLE = 'roots';

describe('groupDigest', () => {
  it('tells NULL, the empty string, zero, the text zero and an integer apart', () => {
    const digests = [null, '', 0, '0', 0n].map((value) => groupDigest(TABLE, [[value]]));
    expect(new Set(digests).size).toBe(digests.length);
  });

  it('tells where one value or row ends and the next begins', () => {
    const digests = [[['ab', 'c']], [['a', 'bc']], [['a'], ['bc']], [['a;s1:b', 'c']], [['a;sb', 'c']], [['a', 'b;sc']]].map((rows) => groupDigest(TABLE, rows));
    expect(new Set(digests).size).toBe(digests.length);
  });

  it('names the table, so equal rows of two tables are two groups', () => {
    expect(groupDigest(TABLE, [['a', 'b']])).not.toBe(groupDigest('resources', [['a', 'b']]));
  });
});
