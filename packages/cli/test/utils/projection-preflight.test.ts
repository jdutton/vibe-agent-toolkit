/**
 * The statement pre-flight in `utils/projection-query.ts`.
 *
 * A typo'd column used to cost a full projection population, because the only
 * place a statement met the schema was after the projection had been built —
 * measured at **8.3 s** on a real adopter tree for `SELECT contentKey,
 * no_such_column FROM blobs`. SQLite resolves names at prepare time, so none of
 * that work was ever needed to know the answer.
 *
 * 🔑 **The ordering is the claim, and it is what these tests assert.** That the
 * statement is refused is already pinned elsewhere; what is new is that it is
 * refused *first*. The negative control is a root that cannot be populated at
 * all: if the pre-flight ran after the population, that root would throw a crawl
 * error and the SQL would never be reached.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../../src/utils/logger.js';
import { assertQueriesCompile, withQueriedProjection } from '../../src/utils/projection-query.js';

const logger = createLogger({ debug: false });

/**
 * A statement naming a column `blobs` does not have.
 *
 * The real column is `contentKey`; this is the shape of the typo the pre-flight
 * exists for, and the failure message must name the real one back.
 */
const TYPO_STATEMENT = 'SELECT contentHash FROM blobs';

/** A statement with a placeholder and nothing to bind to it. */
const UNBOUND_STATEMENT = 'SELECT path FROM resource_realizations WHERE ext = ?';

/** One preflight entry that binds nothing, which is what a `resources.checks` statement is. */
function unbound(sql: string): { sql: string; parameters: readonly string[] } {
  return { sql, parameters: [] };
}

describe('assertQueriesCompile', () => {
  it('accepts a statement the schema can answer, with no corpus anywhere in sight', async () => {
    // The function takes no root, which is the point: nothing has been
    // populated, and the schema alone decides.
    await expect(assertQueriesCompile([unbound('SELECT path FROM resource_realizations')], [])).resolves.toBeUndefined();
  });

  it('accepts a statement over a DERIVED relation, though no lens has run yet', async () => {
    // 🚨 The preflight runs before any lens is evaluated, and the run's query
    // store has no table for an unevaluated relation — that absence is how one
    // is refused. Compiled against that store, every check over `edges` or
    // `claude_context_loads` would be refused here, before it could ever run.
    await expect(assertQueriesCompile([
      unbound('SELECT COUNT(*) FROM edges'),
      unbound('SELECT chainId FROM claude_context_loads'),
    ], [])).resolves.toBeUndefined();
  });

  it('refuses an unknown column and lists the columns the table DOES have', async () => {
    await expect(assertQueriesCompile([unbound(TYPO_STATEMENT)], [])).rejects.toThrow(/contentKey/);
  });

  it('refuses the FIRST bad statement when given several', async () => {
    await expect(assertQueriesCompile([
      unbound('SELECT path FROM resource_realizations'),
      unbound('SELECT * FROM no_such_table'),
      unbound(TYPO_STATEMENT),
    ], [])).rejects.toThrow(/no such table: no_such_table/);
  });

  it('refuses an UNDER-bound statement here, before any population is paid for', async () => {
    // 🚨 The engine would not: a `?` with no value binds NULL and the statement
    // answers "nothing matched" at exit 0. Through `vat resources query` that
    // was `n: 0, status: success` for a forgotten `--param`. The refusal names
    // both counts so the operator can see which side is short.
    await expect(assertQueriesCompile([unbound(UNBOUND_STATEMENT)], []))
      .rejects.toThrow(/1 placeholder and 0 values were bound/);
    await expect(assertQueriesCompile([{ sql: UNBOUND_STATEMENT, parameters: ['.md'] }], []))
      .resolves.toBeUndefined();
  });

  it('does nothing at all for an empty list, so a verb that declares none pays nothing', async () => {
    await expect(assertQueriesCompile([], [])).resolves.toBeUndefined();
  });
});

describe('withQueriedProjection preflight', () => {
  const suite = setupSyncTempDirSuite('vat-preflight');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('refuses the statement BEFORE it tries to populate an unpopulatable root', async () => {
    // 🔑 The ordering assertion. This root does not exist, so a population
    // attempt cannot succeed — and the error that comes back is about the SQL,
    // not about the tree. Reverse the two calls in `withQueriedProjection` and
    // this test reports a filesystem failure instead.
    const missingRoot = safePath.join(tempDir, 'no-such-directory');

    await expect(
      withQueriedProjection(
        { root: missingRoot, verb: 'resources query', perFileRows: 'as-named', logger, preflight: [unbound(TYPO_STATEMENT)], statements: [TYPO_STATEMENT], base: undefined, watched: undefined , onPopulated: undefined, modulesPrinted: undefined},
        () => undefined,
      ),
    ).rejects.toThrow(/contentKey/);
  });
});
