/**
 * What a statement or a check answers does not depend on the order the store was filled in. The
 * store numbers its row sets as they are written, so a cold run numbers them in nearly the order
 * their hashes sort in; the other arm holds the same store with every number reversed, as a store
 * filled the other way round. Statements here state no `ORDER BY` and one check keeps the first few
 * rows, so the scan order is in the answer.
 *
 * Red with the copy into the run database ordered by the number: both cases fail.
 */

import { cpSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { isRowSetTable, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { countersOf, countedQuery, answeredRows, type DataArm, DATA_CONFIG, freshDataArm, ROUTED_PAIRS, writeCleanCorpus } from '../helpers/data-rows.js';
import { storeFileIn } from '../helpers/store-faults.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSuiteContext, executeCli } from './test-common.js';

const CHECK_CONFIG = [
  DATA_CONFIG.trimEnd(),
  '  checks:',
  '    first-nodes:',
  '      description: The first few nodes, in whatever order they lie',
  '      sql: "SELECT blob AS path, pointer, type FROM data__nodes LIMIT 7"',
  '      severity: warning',
  '',
].join('\n');

const context = createSuiteContext('vat-row-set-numbers-', import.meta.url);
let cwd = '';
let filled: DataArm;
let reversed: DataArm;

beforeAll(async () => {
  context.setup();
  cwd = safePath.join(context.createTempDir(), 'corpus');
  writeCleanCorpus(cwd, CHECK_CONFIG);
  commitTestFixture(cwd);
  filled = freshDataArm(context, false);
  reversed = freshDataArm(context, false);
  answeredRows(await countedQuery(context, cwd, filled, 'SELECT blob FROM data__nodes'));
  cpSync(filled.cacheDir, reversed.cacheDir, { recursive: true });
  reverseNumbers(storeFileIn(reversed.cacheDir));
});
afterAll(() => context.cleanup());

/** Negate every row set's number, in its ledger row and its stored rows: the same store, numbered the other way round. */
function reverseNumbers(file: string): void {
  const database = new DatabaseSync(file);
  try {
    const { changes } = database.prepare('UPDATE "row_set_keys" SET "rowSetId" = -"rowSetId"').run();
    expect(changes).toBe(ROUTED_PAIRS);
    for (const { name } of storedRelationSpecs().filter(isRowSetTable)) database.exec(`UPDATE "${name}" SET "rowSetId" = -"rowSetId"`);
  } finally {
    database.close();
  }
}

describe('a store filled in another order', () => {
  it.each([
    'SELECT rowid AS physical, * FROM data__nodes',
    'SELECT rowid AS physical, * FROM data__files',
    'SELECT rowid AS physical, * FROM data__values',
  ])('answers a query alike, rowids included: %s', async (sql) => {
    const runs = [await countedQuery(context, cwd, filled, sql), await countedQuery(context, cwd, reversed, sql)] as const;
    // Both served from their stores: an arm that extracted again would have proved nothing.
    for (const run of runs) expect(countersOf(run.counters, ['rowSet.extracted', 'rowSet.storeServed'])).toEqual({ 'rowSet.extracted': 0, 'rowSet.storeServed': ROUTED_PAIRS });
    expect(answeredRows(runs[1])).toEqual(answeredRows(runs[0]));
    expect(answeredRows(runs[0]).length).toBeGreaterThan(1);
  });

  it('answers a check alike', async () => {
    const findings = async (arm: DataArm): Promise<unknown> => {
      const run = await executeCli(context.binPath, ['resources', 'check', '--format', 'json'], { cwd, env: { VAT_CACHE_DIR: arm.cacheDir } });
      const document = JSON.parse(run.stdout) as Record<string, unknown>;
      return JSON.parse(JSON.stringify(document, (key, value: unknown) => (/^duration|Secs$|^population$/u.test(key) ? undefined : value)));
    };
    const answer = await findings(filled);
    expect(JSON.stringify(answer)).toContain('first-nodes');
    expect(await findings(reversed)).toEqual(answer);
  });
});
