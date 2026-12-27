/**
 * A projection store found damaged in the middle of a command slows it down and never fails it: the
 * command answers as it does with a healthy store, says once that it did without, and marks the file
 * for the next run that can have it to itself to start again. The file opens in every case: damage the
 * open itself sees is `projection-store-damaged.integration.test.ts`, and the query lane, which
 * `vat resources query` and `check` share, is `projection-query-store-lost.system.test.ts`.
 */

import { cpSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commandTree, expectSameAnswerWithoutStore, FAULT_PLANTED, markedDamaged, runOver, STORE_COMMANDS, storeFileIn, type StoreRun, zeroPages } from '../helpers/store-faults.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-store-damaged-', import.meta.url);
let tree: string;

/** Make every stored `blobs.anchors` value unreadable as JSON: SQLite serves the row, VAT cannot read it. */
function garbleAnchors(file: string): void {
  const database = new DatabaseSync(file);
  try {
    expect(Number(database.prepare("UPDATE blobs SET anchors = 'not json'").run().changes), 'the first run filed blob rows').toBeGreaterThan(0);
  } finally {
    database.close();
  }
}

/** Each command's answer over a healthy store, and the cache root it filed that store under. */
const healthy = new Map<string, { readonly run: StoreRun; readonly cacheRoot: string }>();

beforeAll(async () => {
  context.setup();
  tree = commandTree(context);
  for (const command of ['validate', 'resourcesValidate', 'context'] as const) {
    const cacheRoot = context.createTempDir();
    healthy.set(command, { run: await runOver(context, tree, STORE_COMMANDS[command], cacheRoot), cacheRoot });
  }
});

afterAll(() => {
  context.cleanup();
});

/** `command`'s healthy run, and a copy of its store, damaged. */
function damagedAfter(command: string, damage: (file: string) => void): { readonly run: StoreRun; readonly cacheRoot: string } {
  const before = healthy.get(command);
  if (before === undefined) throw new Error(`${command} has no healthy run`);
  const cacheRoot = context.createTempDir();
  cpSync(before.cacheRoot, cacheRoot, { recursive: true });
  damage(storeFileIn(cacheRoot));
  return { run: before.run, cacheRoot };
}

describe('a store damaged after it was written', () => {
  // `vat validate` runs its checks in a second process with a connection of its own, and both lose it.
  it.each([
    ['validate', 'zeroed pages', zeroPages, 2, 'database disk image is malformed'],
    ['context', 'zeroed pages', zeroPages, 1, 'database disk image is malformed'],
    ['validate', 'a value that is not JSON', garbleAnchors, 2, 'a stored row does not decode'],
    ['resourcesValidate', 'a value that is not JSON', garbleAnchors, 1, 'a stored row does not decode'],
  ] as const)('vat %s over %s answers as it does with a healthy one, and marks the file', async (command, _fault, damage, notices, reason) => {
    const { run, cacheRoot } = damagedAfter(command, (file) => damage(file));

    const damaged = await runOver(context, tree, STORE_COMMANDS[command], cacheRoot, FAULT_PLANTED);

    expectSameAnswerWithoutStore(damaged, run, notices);
    expect(damaged.stderr).toContain(`failed (${reason}`);
    expect(damaged.stderr).toContain('The file is damaged: the next run that can have it to itself deletes it and starts an empty one.');
    expect(markedDamaged(storeFileIn(cacheRoot))).toBe(true);
  });

  // The checks child reads tables its parent does not, and the parent holds the store until after it.
  it('is started again by the next vat validate when only its checks child met the damage', async () => {
    const { run, cacheRoot } = damagedAfter('validate', (file) => {
      zeroPages(file, (table) => table === 'resource_tags');
    });

    expectSameAnswerWithoutStore(await runOver(context, tree, STORE_COMMANDS.validate, cacheRoot, FAULT_PLANTED), run, 1);
    const next = await runOver(context, tree, STORE_COMMANDS.validate, cacheRoot);

    expectSameAnswerWithoutStore(next, run, 0);
    expect(next.stderr.split('Discarded it'), next.stderr).toHaveLength(2);
    expect(markedDamaged(storeFileIn(cacheRoot))).toBe(false);
  });
});
