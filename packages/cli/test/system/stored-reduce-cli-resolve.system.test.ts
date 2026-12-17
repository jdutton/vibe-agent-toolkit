/**
 * The resolve step's stored reduce through the built `vat`, one edit: a file gains an import. Three `vat resources query` runs over the I0 corpus of
 * `../helpers/ts-resolve-rows.ts`: a prime, a warm run over the edited tree against the prime's store, and a run
 * over the edited tree against a fresh store directory.
 *
 * - The warm rows equal the fresh store's rows (the three resolve relations, every column).
 * - The warm run recomputes only the subjects the edit reached, by name, every one `changed`: the
 *   edited file's facts moved their `facts` answer. Every other subject is `served`.
 * - The tsconfig step is untouched by the edit: every subject `served`.
 * - The fresh store serves none: every subject is `absent`, so the comparison is against real computing.
 *
 * The in-process classes, one per recorded call kind, are `packages/resources/test/integration/stored-reduce-*`.
 */

import { afterAll, beforeAll, describe, it } from 'vitest';

import { DUMPED_RELATIONS, dumpSqlOf } from '../helpers/cache-differential.js';
import { storedStep, storedThreeRuns, type StoredThreeRuns } from '../helpers/stored-reduce-cli.js';
import { TS_RESOLVE_FILES, TS_RESOLVE_RELATIONS } from '../helpers/ts-resolve-rows.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-stored-reduce-cli-resolve-', import.meta.url);
beforeAll(() => context.setup());
afterAll(() => context.cleanup());

/** The three resolve relations' rows, as JSON text. */
const RESOLVE_SQL = dumpSqlOf(DUMPED_RELATIONS.filter((relation) => TS_RESOLVE_RELATIONS.includes(relation.name as (typeof TS_RESOLVE_RELATIONS)[number])));

/** The edit: `packages/app/src/util.ts` imports the file beside it, which the corpus's app config reaches. */
const EDIT = { 'packages/app/src/util.ts': "import { shared } from './shared/util.js';\nexport const util = shared;\n" };

/** The one demanded config whose program reaches the edited file. */
const EXPECTED_CHANGED = ['packages/app/tsconfig.json: changed'];

describe('the resolve step, stored, through the built vat (system test)', () => {
  let runs: StoredThreeRuns;
  beforeAll(async () => {
    runs = await storedThreeRuns(context, TS_RESOLVE_FILES, EDIT, RESOLVE_SQL);
  });

  it('answers the edited tree with the rows a fresh store computes', () => storedStep.rows(runs));

  it('recomputes, warm, only the subjects the edit reached, each `changed`', () => storedStep.recomputed(runs, 'tsResolve', EXPECTED_CHANGED));

  it('leaves the tsconfig step served: the edit changed no config, listing or tsconfig-read file', () => storedStep.recomputed(runs, 'tsconfig', []));

  it('serves nothing from a fresh store', () => storedStep.fresh(runs, 'tsResolve'));
});
