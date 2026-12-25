/**
 * The opens a derivation makes ahead in a helper thread: the rows and the counts are those of a run
 * that starts none, and the thread does not outlive the derivation.
 */

import { chmodSync, utimesSync, writeFileSync } from 'node:fs';
import workerThreads, { type Worker } from 'node:worker_threads';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { gitMembersOf, type GitObjectReaders, gitTreeKey } from '@vibe-agent-toolkit/utils/git';
import { CANNOT_DENY_READS, createTempDir, plantFiles, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { __closeParkedParseWorkersForTest } from '../../src/parse-pool.js';
import { RunContentCache } from '../../src/projection/content-cache.js';
import { ContributorRegistry, type ExtentContributor } from '../../src/projection/contributor.js';
import { populate } from '../../src/projection/merge.js';
import type { Projection } from '../../src/projection/projection.js';
import { withPopulationRun } from '../../src/projection/run-population.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { filesystemExtentRegistry } from '../helpers/filesystem-population.js';
import { git } from '../helpers/git-fixture.js';

/** What stands for the threshold here: the trees above it need not be large. */
const ENOUGH = vi.hoisted(() => 60);
vi.mock('../../src/projection/opens-worth-a-thread.js', () => ({ OPENS_WORTH_A_THREAD: ENOUGH }));

/** The counts a helper thread could change: every open, every probe, every git process, every thread. */
const COUNTED = ['io.fs.open', 'fs.stat', 'git.calls', 'io.process.spawns', 'io.process.threads'] as const;

/** The file a test takes the permissions of. */
const REFUSED = 'd1/f1.ts';

let large: string;
let small: string;

/** A tracked `node_modules` past the threshold by itself, one file of it markdown: no population keys any of it. */
const NEVER_CONTENT = Object.fromEntries([
  ['node_modules/dep/README.md', '# dep\n'],
  ...Array.from({ length: ENOUGH }, (_, n) => [`node_modules/dep/f${n}.js`, `module.exports = ${n};\n`]),
]) as Record<string, string>;

/** A committed repository of `files` files no parser reads, a tracked `node_modules`, and one ignored file. */
function repositoryOf(files: number): string {
  const root = createTempDir('vat-population-ahead-');
  git(root, 'init', '-q');
  plantFiles(root, { '.gitignore': 'out/\n', ...NEVER_CONTENT, ...Object.fromEntries(Array.from({ length: files }, (_, n) => [`d${n % 20}/f${n}.ts`, `export const n = ${n};\n`])) });
  // Older than the index: git reads again a file as new as the index it is in.
  utimesSync(safePath.join(root, REFUSED), 0, 0);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  plantFiles(root, { 'out/built.ts': 'export {};\n' });
  return root;
}

beforeAll(() => {
  large = repositoryOf(ENOUGH);
  // So that git takes its index's word for a file whose permissions alone changed, and the tree still has a key.
  git(large, 'config', 'core.trustctime', 'false');
  small = repositoryOf(3);
});

afterAll(() => {
  removeTempDir(large);
  removeTempDir(small);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Ran {
  readonly projection: Projection;
  readonly counts: Readonly<Record<(typeof COUNTED)[number], number>>;
}

/** Populate `root` over an empty store, with `extra` registered before the filesystem extent. */
async function populated(root: string, extra?: ExtentContributor): Promise<Ran> {
  await __closeParkedParseWorkersForTest();
  const registry = extra === undefined ? filesystemExtentRegistry() : new ContributorRegistry();
  if (extra !== undefined) {
    registry.register(extra);
    for (const contributor of filesystemExtentRegistry().byStratum('base')) registry.register(contributor);
  }
  const cache = { store: new FakeFactStore(WIDE_STORE_BUDGETS), treeHash: 'tree', treeUnchanged: () => true };
  const members = (readers: GitObjectReaders): ReturnType<typeof gitMembersOf> => {
    const key = gitTreeKey({ cwd: root });
    if (!key.ok) throw new Error('declined');
    return gitMembersOf(key, readers);
  };
  const before = readWorkCounters();
  const { projection } = await withPopulationRun({ root, resolve: members }, (run) => populate({ root, registry, cache, run }));
  const after = readWorkCounters();
  return { projection, counts: Object.fromEntries(COUNTED.map((name) => [name, after[name] - before[name]])) as Ran['counts'] };
}

/** The same population with no file opened ahead. */
async function openingNothingAhead(root: string): Promise<Ran> {
  vi.spyOn(RunContentCache.prototype, 'startOpening').mockReturnValue(undefined);
  const ran = await populated(root);
  vi.restoreAllMocks();
  return ran;
}

/** Give every helper a body that ends only when it is told to stop, and return the ones started. */
function helpersThatOnlyStop(): Worker[] {
  const entry = safePath.join(small, 'out/endless.mjs');
  writeFileSync(entry, [
    "import { workerData } from 'node:worker_threads';",
    'const { states, paths } = workerData;',
    'while (Atomics.load(states, paths.length) === 0) Atomics.wait(states, paths.length, 0, 10);',
  ].join('\n'));
  const started: Worker[] = [];
  const RealWorker = workerThreads.Worker;
  vi.spyOn(workerThreads, 'Worker').mockImplementation(function endless(_entry, options) {
    const helper = new RealWorker(entry, options);
    started.push(helper);
    return helper;
  });
  return started;
}

describe('the members a derivation opens ahead', () => {
  it('gives the same rows and the same counts, but for its one thread', async () => {
    // What a process does once, the first population does.
    await populated(large);
    const alone = await openingNothingAhead(large);
    const helped = await populated(large);

    expect(helped.projection).toEqual(alone.projection);
    expect(alone.counts['fs.stat']).toBeGreaterThanOrEqual(ENOUGH);
    expect(alone.counts['io.process.threads'], 'nothing here is parsed').toBe(0);
    expect(helped.counts).toEqual({ ...alone.counts, 'io.process.threads': 1 });
  });

  it('starts no thread for a small tree, however large its tracked node_modules', async () => {
    expect((await populated(small)).counts['io.process.threads']).toBe(0);
  });

  it.skipIf(CANNOT_DENY_READS)('says of a file with no permission what a run with no helper says', async () => {
    const refused = safePath.join(large, REFUSED);
    chmodSync(refused, 0o000);
    try {
      const alone = await openingNothingAhead(large);
      const helped = await populated(large);
      const row = helped.projection.resourceRealizations.find((realization) => realization.path === REFUSED);

      expect(row?.contentKey).toBeNull();
      expect(helped.projection.resourceRealizations).toEqual(alone.projection.resourceRealizations);
      expect(helped.projection.realizationConditions).toEqual(alone.projection.realizationConditions);
    } finally {
      chmodSync(refused, 0o644);
    }
  });

  it('leaves no thread when the derivation fails with files still to open', async () => {
    const started = helpersThatOnlyStop();
    const failing: ExtentContributor = {
      id: 'a-planted-failure',
      kind: 'planted',
      stratum: 'base',
      readsBlobs: false,
      contribute: () => Promise.reject(new Error('planted')),
    };

    await expect(populated(large, failing)).rejects.toThrow('planted');

    // Node's thread id once the thread is gone.
    const left = started.map(({ threadId }) => threadId);
    await Promise.all(started.map((helper) => helper.terminate()));
    expect(left).toEqual([-1]);
  });
});
