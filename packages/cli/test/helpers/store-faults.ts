/**
 * A projection store that fails while a real `vat` command uses it, planted in the file: another
 * run's write lock, a page of zeros. What the suites over it hold: the command's answer and exit
 * code are the ones it gives with a healthy store, and it says once, on stderr, that it did without.
 */

import { closeSync, existsSync, openSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { TEST_STORE_FAULT_ENV, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { expect } from 'vitest';

import { type createSuiteContext, executeCli, join, oneDocOneSkillTree, writeFileTree } from '../system/test-common.js';
import { commitTestFixture } from '../test-helpers.js';

import { storeFilesUnder } from './projection-store-probe.js';

/** Run with a fault planted: a store failure is survived, not thrown, and a lock is not waited for. */
export const FAULT_PLANTED = { [TEST_STORE_FAULT_ENV]: '0' } as const;

/** Every command that opens the store its own way. */
export const STORE_COMMANDS = {
  query: ['resources', 'query', 'SELECT rawRef, syntacticForm FROM blob_references ORDER BY rawRef, syntacticForm'],
  check: ['resources', 'check'],
  validate: ['validate'],
  resourcesValidate: ['resources', 'validate'],
  inventory: ['inventory', '.'],
  context: ['claude', 'context', '--format', 'json'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** One finished command. */
export interface StoreRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

type SuiteContext = ReturnType<typeof createSuiteContext>;

/** A committed tree of a document, a skill and a memory file, with one check of its own. */
export function commandTree(context: SuiteContext): string {
  const tree = join(context.createTempDir(), 'corpus');
  const files = oneDocOneSkillTree();
  writeFileTree(tree, {
    ...files,
    'CLAUDE.md': '# Memory\n\n@README.md\n',
    'vibe-agent-toolkit.config.yaml': (files['vibe-agent-toolkit.config.yaml'] ?? '').replace(
      'resources:\n',
      'resources:\n  checks:\n    no-stray-ref:\n      description: no reference is stray\n      sql: "SELECT rawRef FROM blob_references WHERE rawRef = \'stray\'"\n',
    ),
  });
  commitTestFixture(tree);
  return tree;
}

/** Run one command over `tree`, its store under `cacheRoot`. */
export async function runOver(context: SuiteContext, tree: string, args: readonly string[], cacheRoot: string, env: Readonly<Record<string, string>> = {}): Promise<StoreRun> {
  const tmp = context.createTempDir();
  return await executeCli(context.binPath, [...args], { cwd: tree, env: { [VAT_CACHE_DIR_ENV]: cacheRoot, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...env } });
}

/** The one store file under a cache root. */
export function storeFileIn(cacheRoot: string): string {
  const [file, ...others] = storeFilesUnder(cacheRoot);
  if (file === undefined || others.length > 0) throw new Error(`expected one store under ${cacheRoot}`);
  return file;
}

/** Whether a run has marked the store at `file` for the next open to start again. */
export function markedDamaged(file: string): boolean {
  return existsSync(`${file}.damaged`);
}

/** Overwrite the first page of every table and index named by `isDamaged` with zeros; the file still opens. */
export function zeroPages(file: string, isDamaged: (table: string) => boolean = () => true): void {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const pageSize = (database.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  const roots = (database.prepare('SELECT tbl_name AS "table", rootpage FROM sqlite_schema WHERE rootpage > 0').all() as Array<{ table: string; rootpage: number }>)
    .filter(({ table }) => isDamaged(table));
  database.close();
  if (roots.length === 0) throw new Error('no page was damaged');
  const handle = openSync(file, 'r+');
  try {
    for (const { rootpage } of roots) writeSync(handle, Buffer.alloc(pageSize), 0, pageSize, (rootpage - 1) * pageSize);
  } finally {
    closeSync(handle);
  }
}

/** The start of the notice that a run lost its store. */
export const STORE_LOST = 'so the rest of this run does without it';

/** A report without what differs between two right runs: how long it took, and where its facts came from. */
function answerOf(stdout: string): string {
  return stdout.split('\n').filter((line) => !/^\s*"?(?:duration(?:Ms|Secs)|population|populationSecs|lensSecs)"?:/u.test(line)).join('\n');
}

/**
 * Hold a run that lost its store to a run that had one.
 *
 * @param lost - The run under test
 * @param healthy - The same command over the same tree with a healthy store
 * @param notices - How many processes of the command lost the store: each says so once
 */
export function expectSameAnswerWithoutStore(lost: StoreRun, healthy: StoreRun, notices: number): void {
  expect(healthy.stderr).not.toContain(STORE_LOST);
  expect(lost.stderr.split(STORE_LOST).length - 1, lost.stderr).toBe(notices);
  expect(lost.status, `${lost.stdout}\n${lost.stderr}`).toBe(healthy.status);
  expect(answerOf(lost.stdout)).toBe(answerOf(healthy.stdout));
}
