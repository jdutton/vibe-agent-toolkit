/**
 * A projection store that cannot be used right now slows a command down and never fails it: another
 * run holds the write lock, or `VAT_CACHE_DIR` cannot be written. The command answers as it does with
 * a store, says once that it did without, and leaves the file as it is.
 *
 * The lock is held by this process on a connection of its own: a child `vat` meets it exactly as it
 * meets another run's, and it is held until the child has finished, so nothing here is a race.
 */

import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { commandTree, expectSameAnswerWithoutStore, FAULT_PLANTED, markedDamaged, runOver, STORE_COMMANDS, STORE_LOST, storeFileIn } from '../helpers/store-faults.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSkillMarkdown, createSuiteContext, join, writeFileTree } from './test-common.js';

const context = createSuiteContext('vat-store-unavailable-', import.meta.url);
let tree: string;

beforeAll(() => {
  context.setup();
  tree = commandTree(context);
});

afterAll(() => {
  context.cleanup();
});

describe('a store another run is writing', () => {
  // `vat validate` runs its checks in a second process with a connection of its own, and both lose it.
  it.each([
    ['query', 1],
    ['check', 1],
    ['validate', 2],
    ['inventory', 1],
  ] as const)('vat %s answers as it does with the store, saying so', async (command, notices) => {
    const cacheRoot = context.createTempDir();
    const args = STORE_COMMANDS[command];
    const healthy = await runOver(context, tree, args, cacheRoot);
    const other = new DatabaseSync(storeFileIn(cacheRoot));
    try {
      // Emptied, so the command has everything to file, and then locked.
      const tables = other.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all() as Array<{ name: string }>;
      other.exec(tables.map(({ name }) => `DELETE FROM "${name}";`).join(''));
      other.exec('BEGIN IMMEDIATE');
      const locked = await runOver(context, tree, args, cacheRoot, FAULT_PLANTED);

      expectSameAnswerWithoutStore(locked, healthy, notices);
      expect(locked.stderr).toContain('failed (database is locked)');
    } finally {
      other.close();
    }
    expect(markedDamaged(storeFileIn(cacheRoot)), 'the file is still there, and nothing is held against it').toBe(false);
  });
});

/** A project whose one skill is plugin-local: its `skills.include` matches no pool skill. */
const PLUGIN_LOCAL_TREE: Readonly<Record<string, string>> = {
  'vibe-agent-toolkit.config.yaml': [
    'skills:',
    '  include:',
    '    - "pool-that-does-not-exist/**/SKILL.md"',
    'claude:',
    '  marketplaces:',
    '    m:',
    '      owner:',
    '        name: Test Org',
    '      plugins:',
    '        - name: p',
    '          description: A plugin whose skill is plugin-local',
    '          skills: "*"',
    '',
  ].join('\n'),
  'plugins/p/skills/demo/SKILL.md': createSkillMarkdown('demo'),
};

/** `chmod 555` on the cache root: no store can be made under it. POSIX only, and never as root. */
describe.skipIf(CANNOT_DENY_READS)('a cache root that cannot be written', () => {
  let cacheRoot: string;

  beforeAll(() => {
    cacheRoot = context.createTempDir();
    chmodSync(cacheRoot, 0o555);
  });

  afterAll(() => {
    chmodSync(cacheRoot, 0o755);
  });

  it.each([[['resources', 'validate']], [['skills', 'validate']]])('vat %j runs without a store, saying so once', async (args) => {
    const run = await runOver(context, tree, args, cacheRoot, FAULT_PLANTED);

    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stderr.split(STORE_LOST)).toHaveLength(2);
    expect(run.stderr).toContain('EACCES: permission denied, mkdir');
    expect(run.stderr).toContain('or point VAT_CACHE_DIR at a directory that is.');
  });

  // The skill is a pool skill, so a delegated phase enumerates the home. Nothing is built, which is
  // the finding both runs report.
  it('vat verify over a pool skill answers as it does with a store, saying so', async () => {
    const healthy = await runOver(context, tree, ['verify'], context.createTempDir());
    const run = await runOver(context, tree, ['verify'], cacheRoot, FAULT_PLANTED);

    expect(run.stdout).toContain('phases:');
    expectSameAnswerWithoutStore(run, healthy, 1);
  });

  // Every skill is plugin-local, so no delegated phase enumerates the home and only the in-process
  // phases' optional stored-document question meets the store: it goes unanswered, with no notice.
  it('vat verify, asking the store only an optional question, says nothing', async () => {
    const pluginLocal = join(context.createTempDir(), 'plugin-local');
    writeFileTree(pluginLocal, PLUGIN_LOCAL_TREE);
    commitTestFixture(pluginLocal);
    const built = await runOver(context, pluginLocal, ['build'], context.createTempDir());
    expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);

    const { status, stdout, stderr } = await runOver(context, pluginLocal, ['verify'], cacheRoot, FAULT_PLANTED);

    const report = parse(stdout) as { error?: unknown; data: { phases: ReadonlyArray<{ name: string }> } };
    expect(report.error, `${stdout}\n${stderr}`).toBeUndefined();
    expect(stderr).not.toContain('EACCES');
    expect(report.data.phases.map((phase) => phase.name)).toEqual(expect.arrayContaining(['files-config-dests', 'packaged-content', 'consistency']));
    // The exit is the findings' (the marketplace's missing license).
    expect(status, `${stdout}\n${stderr}`).toBe(1);
  });
});
