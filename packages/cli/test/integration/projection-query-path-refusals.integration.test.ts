/**
 * What a statement over paths alone says of a file refused or mis-decoded in an earlier run: it reads
 * no row for what a file holds, and still reports every file a full read reports.
 */

import { BLOB_PARSE_FAILED } from '@vibe-agent-toolkit/resources';
import { overOutputRowsMarkdown } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ask, EVERY_REFERENCE, onStore, PATHS, queryLaneDirs, TREE_A } from '../helpers/query-lane-asks.js';

/** What one test makes. */
const { plantTree, freshCache, removeAll } = queryLaneDirs();

afterEach(() => {
  vi.unstubAllEnvs();
  removeAll();
});

describe('a statement over paths alone, on a file an earlier run refused', () => {
  // The full read is the reference: whatever it says of a file, the narrow one says too.
  it('warns of a file refused, failed or mis-decoded in an earlier run exactly as a per-file read does', async () => {
    const store = freshCache();
    const binary = '\u0000\u0001\u0002 binary';
    const refusing = plantTree({ ...TREE_A, 'binary.md': `${binary}\n`, 'failed.md': `${binary} too\n`, 'latin.md': Uint8Array.of(0x23, 0x20, 0xe9, 0x0a) });
    await ask(refusing, PATHS);
    // No bytes make a parser throw, so the stored failure is made of the other refusal's row.
    onStore(store, (database) => {
      const { changes } = database.prepare('UPDATE "blob_conditions" SET "code" = ?, "message" = ? WHERE "blobId" = (SELECT "blobId" FROM "blob_keys" JOIN "resource_realizations" USING ("contentKey") WHERE "path" = \'failed.md\' LIMIT 1)')
        .run(BLOB_PARSE_FAILED, 'parse failed: a parser threw');
      expect(Number(changes)).toBe(1);
    });

    const paths: string[] = [];
    const perFile: string[] = [];
    expect((await ask(refusing, EVERY_REFERENCE, perFile)).population).toBe('store');
    expect((await ask(refusing, PATHS, paths)).population).toBe('store');

    expect(perFile.join('\n')).toMatch(/declined 2 of 5 blob\(s\) \(1 .*, 1 parse failed/u);
    expect(perFile.join('\n')).toMatch(/mis-decoded 1 of 5 blob\(s\)/u);
    expect(paths).toEqual(perFile);
  });

  it('refuses again a file whose refusal is never filed', async () => {
    freshCache();
    const refusing = plantTree({ 'refused.md': overOutputRowsMarkdown(null) });
    const [cold, again]: [string[], string[]] = [[], []];
    await ask(refusing, PATHS, cold);

    expect((await ask(refusing, PATHS, again)).population, 'the store does not cover the file').toBe('derived');
    expect(cold.join('\n')).toMatch(/over a parse limit/u);
    expect(again.join('\n')).toMatch(/over a parse limit/u);
  });
});
