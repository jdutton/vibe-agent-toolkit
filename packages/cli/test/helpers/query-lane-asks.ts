/**
 * The query lane asked in process over small committed trees and a store of their own: what the
 * suites over a store hit share.
 */

import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { safePath } from '@vibe-agent-toolkit/utils';
import { VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { createTempDir, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { vi } from 'vitest';

import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { commitTestFixture } from '../test-helpers.js';

import { storeFilesUnder } from './projection-store-probe.js';

/** The directories one owner (a test, or a suite) makes, removed together. */
interface QueryLaneDirs {
  /** A committed tree of files (root-relative path to content) in a fresh directory: its root. */
  readonly plantTree: (files: Readonly<Record<string, string | Uint8Array>>) => string;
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
    plantTree: (files) => {
      const root = make('vat-stored-copy-tree-');
      for (const [name, content] of Object.entries(files)) writeFileSync(safePath.join(root, name), content);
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

/** One answered run: what each statement returned, where the population came from, and whether it held every per-file row. */
interface Answered {
  readonly rows: readonly unknown[];
  readonly population: string;
  readonly whole: boolean;
}

/**
 * Ask `root` some statements in one run of the query lane, as `vat resources query` asks its one.
 *
 * @param root - The tree
 * @param statements - The SQL
 * @param options - Where the lane's warnings go, and which per-file rows the run reads
 * @returns What the run answered, statement by statement
 */
export async function askAll(root: string, statements: readonly string[], options: { warnings?: string[]; perFileRows?: 'all' | 'as-named' } = {}): Promise<Answered> {
  const noop = (): void => undefined;
  let answer: Answered | undefined;
  await withQueriedProjection(
    {
      root,
      verb: 'resources query',
      perFileRows: options.perFileRows ?? 'as-named',
      logger: { info: noop, warn: (message) => options.warnings?.push(message), error: noop, debug: noop },
      statements,
      base: undefined,
    },
    (query, provenance, _extent, projection) => {
      answer = { rows: statements.map((statement) => query(statement)), population: provenance.population, whole: 'astReferences' in projection };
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
