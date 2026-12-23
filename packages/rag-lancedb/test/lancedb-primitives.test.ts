import { readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it, vi } from 'vitest';

import { openRagStore } from '../src/lancedb-primitives.js';

const SOURCE = safePath.join(import.meta.dirname, '../src');

/** The pages the fake serves, each asked for by the token of the one before. */
const pages = vi.hoisted(() => ({ all: [] as ReadonlyArray<{ tables: string[]; pageToken?: string }> }));

vi.mock('@lancedb/lancedb', () => ({
  connect: async () => ({
    listTables: async (options?: { pageToken?: string }) => {
      const asked = options?.pageToken;
      const at = asked === undefined ? 0 : pages.all.findIndex((page) => page.pageToken === asked) + 1;
      return pages.all[at] ?? { tables: [] };
    },
  }),
}));

describe('tableNames', () => {
  it('walks every page, including one shorter than the others that is not the last', async () => {
    pages.all = [{ tables: ['a', 'b'], pageToken: 't1' }, { tables: ['c'], pageToken: 't2' }, { tables: ['d', 'e'] }];
    expect(await (await openRagStore('/db')).tableNames()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('returns no names for an empty database', async () => {
    pages.all = [{ tables: [] }];
    expect(await (await openRagStore('/db')).tableNames()).toEqual([]);
  });
});

// A type of the library's in another file is one of its live objects about to be used there.
it('no other file imports the library, not even its types', () => {
  const importing = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && /(?:from|import\(?)\s*'(?:@lancedb\/|apache-arrow)/u.test(readFileSync(safePath.join(SOURCE, file), 'utf8')));
  expect(importing).toEqual(['lancedb-primitives.ts']);
});
