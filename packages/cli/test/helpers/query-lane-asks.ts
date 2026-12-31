/**
 * The query lane asked in process over small committed trees and a store of their own: what the
 * suites over a store hit share.
 */

import { DatabaseSync } from 'node:sqlite';

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { createTempDir, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, vi } from 'vitest';

import { createProgressWriter, rowsWatchOf } from '../../src/commands/resources/check-progress.js';
import { runOutcome } from '../../src/commands/resources/check.js';
import { loadConfigCached } from '../../src/utils/config-loader.js';
import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { storeFilesUnder } from './projection-store-probe.js';

/** The directories one owner (a test, or a suite) makes, removed together. */
interface QueryLaneDirs {
  /** A committed tree of files (root-relative path to content) in a fresh directory, or in a `folder` of one: its root. */
  readonly plantTree: (files: Readonly<Record<string, string | Uint8Array>>, folder?: string) => string;
  /** Point the lane at a fresh, empty store directory, until the environment is unstubbed. */
  readonly freshCache: () => string;
  /** Remove every directory made so far. */
  readonly removeAll: () => void;
}

/** @returns An owner holding no directory yet */
export function queryLaneDirs(): QueryLaneDirs {
  const made: string[] = [];
  const make = (prefix: string): string => {
    const dir = createTempDir(prefix);
    made.push(dir);
    return dir;
  };
  return {
    plantTree: (files, folder = '.') => {
      const root = writeCorpus(safePath.join(make('vat-stored-copy-tree-'), folder), files);
      commitTestFixture(root);
      return root;
    },
    freshCache: () => {
      const cache = make('vat-stored-copy-cache-');
      vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
      return cache;
    },
    removeAll: () => { for (const dir of made.splice(0)) removeTempDir(dir); },
  };
}

/** One tree for a whole suite, and its own store: both are made before its first test and removed after its last. */
export function suiteTree(files: Readonly<Record<string, string>>): { readonly dirs: QueryLaneDirs; readonly root: () => string } {
  const dirs = queryLaneDirs();
  let root = '';
  beforeAll(() => {
    dirs.freshCache();
    root = dirs.plantTree(files);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    dirs.removeAll();
  });
  return { dirs, root: () => root };
}

/** One answered run: what each statement returned, the findings of the routed files with no rows, where the population came from, and whether it held every per-file row. */
interface Answered {
  readonly rows: readonly unknown[];
  readonly findings: readonly unknown[];
  readonly population: string;
  readonly whole: boolean;
}

/**
 * Ask `root` some statements in one run of the query lane, as `vat resources query` asks its one.
 *
 * @param root - The tree
 * @param statements - The SQL
 * @param options - Where the lane's warnings go, which per-file rows the run reads, what supervises it, and what is called before the first statement runs
 * @returns What the run answered, statement by statement
 */
export async function askAll(root: string, statements: readonly string[], options: { warnings?: string[]; perFileRows?: 'all' | 'as-named'; watched?: Parameters<typeof withQueriedProjection>[0]['watched']; asking?: (projection: Parameters<Parameters<typeof withQueriedProjection>[1]>[3]) => void } = {}): Promise<Answered> {
  const noop = (): void => undefined;
  let answer: Answered | undefined;
  let findings: Answered['findings'] = [];
  await withQueriedProjection(
    {
      root,
      verb: 'resources query',
      perFileRows: options.perFileRows ?? 'as-named',
      logger: { info: noop, warn: (message) => options.warnings?.push(message), error: noop, debug: noop },
      statements,
      base: undefined,
      watched: options.watched, onPopulated: ({ rowSetFindings }) => { findings = rowSetFindings; }, modulesPrinted: undefined,
    },
    (query, provenance, _extent, projection) => {
      options.asking?.(projection);
      answer = { rows: statements.map((statement) => query(statement)), findings, population: provenance.population, whole: 'astReferences' in projection };
    },
  );
  if (answer === undefined) throw new Error('the query lane never ran its work');
  return answer;
}

/** {@link askAll} of one statement. */
export async function ask(root: string, statement: string, warnings: string[] = []): Promise<{ rows: unknown; population: string }> {
  const { rows, population } = await askAll(root, [statement], { warnings });
  return { rows: rows[0], population };
}

/** Every reference row, in a fixed order: what the run database answers with. */
export const EVERY_REFERENCE = 'SELECT blob, ordinal, syntacticForm, rawRef FROM blob_references ORDER BY blob, ordinal';

/** One path column: the shape of most path questions. */
export const PATHS = 'SELECT path FROM resource_realizations ORDER BY path';

/** A tree with an AST reference (a markdown link) and a lexical one (an `@` import). */
export const TREE_A = { 'a.md': '# A\n\nSee [b](./b.md) and @b.md.\n', 'b.md': '# B of tree A\n' };

/** Run one write on the one store under `cache`. */
export function onStore(cache: string, body: (database: DatabaseSync) => void): void {
  const [file] = storeFilesUnder(cache);
  if (file === undefined) throw new Error('no store was written');
  const database = new DatabaseSync(file);
  try {
    body(database);
  } finally {
    database.close();
  }
}

type CheckRun = Awaited<ReturnType<typeof runOutcome>>;

/** What a supervised run is told of its modules and its reduces, which a test that counts files looks past. */
export const NO_MODULES = { moduleStarts: (): void => undefined, moduleEnds: (): void => undefined, reduceStarts: (): void => undefined, reduceEnds: (): void => undefined };

/** What `vat resources check` finds at `root`, the logger's lines pushed on `shown`: its progress written to `progressLog`, and what its modules print kept in `printed`, where they are given. */
export function checkRun(root: string, checks: Readonly<Record<string, ResourceCheck>>, shown: string[], only?: readonly string[], { progressLog, printed }: { readonly progressLog?: string; readonly printed?: string[] } = {}): Promise<CheckRun> {
  const noop = (): void => undefined;
  const show = (message: string): void => { shown.push(message); };
  return runOutcome({
    root, checks, only, base: undefined, logger: { info: show, warn: show, error: noop, debug: noop },
    validation: loadConfigCached(root, 'source')?.resources?.validation, observed: printed === undefined ? undefined : { selected: noop, printed: (lines) => { printed.push(...lines); } },
    onProgress: progressLog === undefined ? undefined : createProgressWriter({ progressLog }), watched: progressLog === undefined ? undefined : rowsWatchOf({ progressLog }),
  });
}
