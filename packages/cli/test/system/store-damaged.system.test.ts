/**
 * A projection store found damaged in the middle of a command slows it down and never fails it: the
 * command answers as it does with a healthy store, says once that it did without, and deletes the
 * file as it ends, so the next run starts an empty store. The file opens in every case: damage the
 * open itself sees is `projection-store-damaged.integration.test.ts`.
 */

import { cpSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { commandTree, expectSameAnswerWithoutStore, FAULT_PLANTED, runOver, STORE_COMMANDS, storeFileIn, zeroPages } from '../helpers/store-faults.js';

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

beforeAll(() => {
  context.setup();
  tree = commandTree(context);
});

afterAll(() => {
  context.cleanup();
});

describe('a store damaged after it was written', () => {
  // `vat validate` runs its checks in a second process with a connection of its own, and both lose it.
  it.each([
    ['query', 'zeroed pages', zeroPages, 1, 'database disk image is malformed'],
    ['check', 'zeroed pages', zeroPages, 1, 'database disk image is malformed'],
    ['validate', 'zeroed pages', zeroPages, 2, 'database disk image is malformed'],
    ['context', 'zeroed pages', zeroPages, 1, 'database disk image is malformed'],
    ['validate', 'a value that is not JSON', garbleAnchors, 2, 'a stored row does not decode'],
  ] as const)('vat %s over %s answers as it does with a healthy one, and deletes the file', async (command, _fault, damage, notices, reason) => {
    const healthyRoot = context.createTempDir();
    const args = STORE_COMMANDS[command];
    const healthy = await runOver(context, tree, args, healthyRoot);
    const cacheRoot = context.createTempDir();
    cpSync(healthyRoot, cacheRoot, { recursive: true });
    damage(storeFileIn(cacheRoot));

    const damaged = await runOver(context, tree, args, cacheRoot, FAULT_PLANTED);

    expectSameAnswerWithoutStore(damaged, healthy, notices);
    expect(damaged.stderr).toContain(`failed (${reason}`);
    expect(damaged.stderr).toContain('it is deleted, and started again, once no other run has it open');
    expect(storeFilesUnder(cacheRoot)).toEqual([]);
  });
});
