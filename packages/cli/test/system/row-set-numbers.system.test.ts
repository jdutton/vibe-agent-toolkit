/**
 * What `vat resources check` answers does not depend on the order the store was filled in. The
 * store numbers its row sets and its content keys as they are written, so a cold run numbers them in nearly the order
 * their hashes sort in; the other arm holds the same store with every number reversed, as a store
 * filled the other way round. The checks state no `ORDER BY` and keep the first few rows, so the
 * scan order is in the answer. Every relation's rows, `rowid` included, are compared below the CLI,
 * in projection-sqlite's `row-set-numbers.integration.test.ts`.
 *
 * Red with the copy into the run database ordered by the number, and with the store off.
 */

import { cpSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { isRowSetTable, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { safePath, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { countedQuery, answeredRows, type DataArm, DATA_CONFIG, freshDataArm, ROUTED_PAIRS, writeCleanCorpus } from '../helpers/data-rows.js';
import { BLOB_TABLES } from '../helpers/projection-store-probe.js';
import { storeFileIn } from '../helpers/store-faults.js';
import { runWithWorkCounters } from '../helpers/work-counter-run.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSuiteContext } from './test-common.js';

const CHECK_CONFIG = [
  DATA_CONFIG.trimEnd(),
  '  checks:',
  '    first-nodes:',
  '      description: The first few nodes, in whatever order they lie',
  '      sql: "SELECT blob AS path, pointer, type FROM data__nodes LIMIT 7"',
  '      severity: warning',
  '    first-references:',
  '      description: The first few references, in whatever order they lie',
  '      sql: "SELECT blob AS path, ordinal, rawRef FROM blob_references LIMIT 2"',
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

/** Negate every number of both numbered tiers, in its ledger row and its stored rows: the same store, numbered the other way round. */
function reverseNumbers(file: string): void {
  const database = new DatabaseSync(file);
  try {
    const { changes } = database.prepare('UPDATE "row_set_keys" SET "rowSetId" = -"rowSetId"').run();
    expect(changes).toBe(ROUTED_PAIRS);
    for (const { name } of storedRelationSpecs().filter(isRowSetTable)) database.exec(`UPDATE "${name}" SET "rowSetId" = -"rowSetId"`);
    for (const name of ['blob_keys', ...BLOB_TABLES.map((spec) => spec.name)]) database.exec(`UPDATE "${name}" SET "blobId" = -"blobId"`);
  } finally {
    database.close();
  }
}

it('a check answers alike from a store filled in another order', async () => {
  const findings = async ({ cacheDir, tmpDir, storeOff }: DataArm): Promise<Record<string, unknown>> => {
    const run = await runWithWorkCounters(context, cwd, ['resources', 'check', '--format', 'json'], { cacheDir, tmpDir, storeOff, probeRoot: null, cores: null });
    expect(run.result.status, run.result.stderr).toBe(0);
    // Served from the store, whichever of its processes read it: a run that extracted again never read the numbers.
    const counted = (name: WorkCounter): number => run.dumps.reduce((sum, { counters }) => sum + counters[name], 0);
    expect([counted('rowSet.extracted'), counted('rowSet.storeServed')]).toEqual([0, ROUTED_PAIRS]);
    const document = JSON.parse(run.result.stdout) as Record<string, unknown>;
    return JSON.parse(JSON.stringify(document, (key, value: unknown) => (/^duration|Secs$|^population$/u.test(key) ? undefined : value))) as Record<string, unknown>;
  };
  const answer = await findings(filled);
  // The seven nodes and the corpus's two references, of two files, are in the answer, so what lies first is too.
  expect(answer['findings']).toHaveLength(9);
  expect(await findings(reversed)).toEqual(answer);
});
