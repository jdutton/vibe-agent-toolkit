/**
 * `DeclaredReads.identify`: a declared pair's identity without a row read. A stored resolve answer is
 * valid while the identities it read are equal, so identity must be the row-set id text (or the code
 * of the pair's absence) and must cost no read, while the declared set still holds.
 *
 * Planted reds, each seen failing before the build passed it:
 * - `identify` calls the backing read. Observable: `reads.count` is 1 where this file asserts 0. A
 *   correct build reads nothing, whatever the pairs.
 * - `identify` skips the declared-set check. Observable: the undeclared pair resolves where this file
 *   asserts a rejection naming it. A correct build refuses it, as `read` does.
 */

import { describe, expect, it } from 'vitest';

import { keyContent } from '../src/content-key.js';
import { declaredPairKey, declaredReadsOver, type DeclaredPair } from '../src/projection/declared-reads.js';
import { dataRoutingFor, tsRoutingFor } from '../src/projection/router.js';
import { rowSetIdOf, rowSetIdText } from '../src/projection/row-set-id.js';
import type { DataRouteRow } from '../src/schemas/projection-data.js';

const ROOT = 'root-1';
const CONFIG = { resources: { extractors: { data: { exclude: ['secret/**'] } } } };
const BLOB_A = keyContent('{"a": 1}', 'none').key;
const BLOB_B = keyContent('{"a": 2}', 'none').key;

const ROUTES: readonly DataRouteRow[] = [
  { root: ROOT, path: 'package.json', blob: BLOB_A, variant: 'json', state: 'facts', code: null },
  { root: ROOT, path: 'other/package.json', blob: BLOB_A, variant: 'json', state: 'facts', code: null },
  { root: ROOT, path: 'edited/package.json', blob: BLOB_B, variant: 'json', state: 'facts', code: null },
  { root: ROOT, path: 'bad/package.json', blob: null, variant: 'json', state: 'defective', code: 'DATA_PARSE_ERROR' },
];

/** @returns The pair `path` read as json under the fixture's root */
function pair(path: string): DeclaredPair {
  return { root: ROOT, path, instance: 'data', variant: 'json' };
}

/** A handle over `declared`, with a backing read that counts. */
function handleOver(declared: readonly DeclaredPair[]): { readonly handle: ReturnType<typeof declaredReadsOver>; readonly reads: { count: number } } {
  const reads = { count: 0 };
  const handle = declaredReadsOver(declared, {
    routing: { data: dataRoutingFor(CONFIG), ts: tsRoutingFor(CONFIG) },
    routes: ROUTES,
    tsRoutes: undefined,
    read: () => {
      reads.count++;
      return Promise.reject(new Error('identify must read no rows'));
    },
    noRows: () => ({ remedy: 'fix it', retryable: false }),
  });
  return { handle, reads };
}

describe('DeclaredReads.identify', () => {
  const declared = ['package.json', 'other/package.json', 'edited/package.json', 'bad/package.json', 'notes/a.txt', 'secret/package.json'].map((path) => pair(path));

  it('answers a routed pair with its row-set id text and a pair with no rows with its absence code, reading nothing', async () => {
    const { handle, reads } = handleOver(declared);
    const identities = await handle.identify(declared);
    expect(identities.get(declaredPairKey(pair('package.json')))).toBe(rowSetIdText(rowSetIdOf(BLOB_A, 'data', 'json')));
    expect(identities.get(declaredPairKey(pair('edited/package.json')))).toBe(rowSetIdText(rowSetIdOf(BLOB_B, 'data', 'json')));
    expect(identities.get(declaredPairKey(pair('bad/package.json')))).toBe('DATA_PARSE_ERROR');
    expect(identities.get(declaredPairKey(pair('notes/a.txt')))).toBe('DATA_REQUEST_UNROUTED');
    expect(identities.get(declaredPairKey(pair('secret/package.json')))).toBe('DATA_REQUEST_UNROUTED');
    expect(identities.size).toBe(declared.length);
    expect(reads.count).toBe(0);
  });

  it('gives equal bytes one identity and different bytes another, whatever the path', async () => {
    const { handle } = handleOver(declared);
    const identities = await handle.identify(declared);
    expect(identities.get(declaredPairKey(pair('other/package.json')))).toBe(identities.get(declaredPairKey(pair('package.json'))));
    expect(identities.get(declaredPairKey(pair('edited/package.json')))).not.toBe(identities.get(declaredPairKey(pair('package.json'))));
  });

  it('declares its places: a pair outside the declared set rejects, naming it, before anything is answered', async () => {
    const { handle, reads } = handleOver([pair('package.json')]);
    await expect(handle.identify([pair('package.json'), pair('other/package.json')])).rejects.toThrow(/'other\/package\.json'.*not declared/u);
    expect(reads.count).toBe(0);
  });
});
