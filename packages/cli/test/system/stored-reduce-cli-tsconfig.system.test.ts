/**
 * The tsconfig step's stored reduce through the built `vat`, one edit: a source file appears under a
 * directory a config includes. Three `vat resources query` runs over the I0 corpus of
 * `../helpers/ts-resolve-rows.ts`: a prime, a warm run over the edited tree against the prime's store, and a run
 * over the edited tree against a fresh store directory.
 *
 * - The warm rows equal the fresh store's rows (the `tsconfig_*` relations, every column).
 * - The warm run recomputes only the subjects the edit reached, by name, every one `changed`: the
 *   directory's listing moved their `entries` answer. Every other subject is `served`.
 * - The fresh store serves none: every subject is `absent`, so the comparison is against real computing.
 *
 * The in-process classes, one per recorded call kind, are `packages/resources/test/integration/stored-reduce-*`.
 */

import { afterAll, beforeAll, describe, it } from 'vitest';

import { DUMPED_RELATIONS, dumpSqlOf } from '../helpers/cache-differential.js';
import { storedStep, storedThreeRuns, type StoredThreeRuns } from '../helpers/stored-reduce-cli.js';
import { TS_RESOLVE_FILES } from '../helpers/ts-resolve-rows.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-stored-reduce-cli-tsconfig-', import.meta.url);
beforeAll(() => context.setup());
afterAll(() => context.cleanup());

/** The `tsconfig_*` relations' rows, as JSON text. */
const TSCONFIG_SQL = dumpSqlOf(DUMPED_RELATIONS.filter((relation) => relation.name.startsWith('tsconfig_')));

/** The edit: a file under `packages/lib/src`, which `packages/lib/tsconfig.json` includes. */
const EDIT = { 'packages/lib/src/added.ts': 'export const added = 1;\n' };

/** The one demanded config that includes the edited directory (`tsconfig.build.json` extends `tsconfig.json`, which no script invokes). */
const EXPECTED_CHANGED = ['packages/lib/tsconfig.build.json: changed'];

describe('the tsconfig step, stored, through the built vat (system test)', () => {
  let runs: StoredThreeRuns;
  beforeAll(async () => {
    runs = await storedThreeRuns(context, TS_RESOLVE_FILES, EDIT, TSCONFIG_SQL);
  });

  it('answers the edited tree with the rows a fresh store computes', () => storedStep.rows(runs));

  it('recomputes, warm, only the subjects the edit reached, each `changed`', () => storedStep.recomputed(runs, 'tsconfig', EXPECTED_CHANGED));

  it('serves nothing from a fresh store', () => storedStep.fresh(runs, 'tsconfig'));
});
