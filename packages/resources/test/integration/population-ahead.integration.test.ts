/**
 * What a derivation starts before it needs it (the ignored listing, the members' opens): the rows
 * and the counts are those of a run that starts nothing, and nothing outlives the derivation.
 */

import childProcess, { type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { chmodSync, utimesSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { gitMembersOf, type GitObjectReaders, gitTreeKey } from '@vibe-agent-toolkit/utils/git';
import { CANNOT_DENY_READS, createTempDir, plantFiles, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { __closeParkedParseWorkersForTest } from '../../src/parse-pool.js';
import { OPENS_WORTH_A_THREAD, RunContentCache } from '../../src/projection/content-cache.js';
import { ContributorRegistry, type ExtentContributor } from '../../src/projection/contributor.js';
import { populate } from '../../src/projection/merge.js';
import type { Projection } from '../../src/projection/projection.js';
import { withPopulationRun } from '../../src/projection/run-population.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { filesystemExtentRegistry } from '../helpers/filesystem-population.js';
import { git } from '../helpers/git-fixture.js';

/** The counts a helper thread could change: every open, every probe, every git process, every thread. */
const COUNTED = ['io.fs.open', 'fs.stat', 'git.calls', 'io.process.spawns', 'io.process.threads'] as const;

/** The file a test takes the permissions of. */
const REFUSED = 'd1/f1.ts';

let large: string;
let small: string;

/** A committed repository of `files` files no parser reads, and one ignored file. */
function repositoryOf(files: number): string {
  const root = createTempDir('vat-population-ahead-');
  git(root, 'init', '-q');
  plantFiles(root, { '.gitignore': 'out/\n', ...Object.fromEntries(Array.from({ length: files }, (_, n) => [`d${n % 20}/f${n}.ts`, `export const n = ${n};\n`])) });
  // Older than the index: git reads again a file as new as the index it is in.
  utimesSync(safePath.join(root, REFUSED), 0, 0);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  plantFiles(root, { 'out/built.txt': 'x\n' });
  return root;
}

beforeAll(() => {
  large = repositoryOf(OPENS_WORTH_A_THREAD);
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

/** Every ignored listing started ahead while a test runs; an `endless` one never ends by itself. */
function startedListings(listing: 'real' | 'endless'): ChildProcess[] {
  const started: ChildProcess[] = [];
  const { execFile } = childProcess;
  vi.spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], options: ExecFileOptions, done: () => void) => {
    const child = listing === 'endless' ? execFile(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], options, done) : execFile(file, args, options, done);
    started.push(child);
    return child;
  }) as typeof execFile);
  return started;
}

const isGone = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

describe('the members a derivation opens ahead', () => {
  it('gives the same rows and the same counts, but for its one thread', async () => {
    // What a process does once, the first population does.
    await populated(large);
    const alone = await openingNothingAhead(large);
    const helped = await populated(large);

    expect(helped.projection.resourceRealizations).toEqual(alone.projection.resourceRealizations);
    expect(alone.counts['fs.stat']).toBeGreaterThanOrEqual(OPENS_WORTH_A_THREAD);
    expect(helped.counts).toEqual({ ...alone.counts, 'io.process.threads': alone.counts['io.process.threads'] + 1 });
  });

  it('starts no thread for a small tree', async () => {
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
});

describe('the ignored listing a derivation starts ahead', () => {
  it('is the one ignored listing of the run, and gone when the run is over', async () => {
    const started = startedListings('real');
    const { projection } = await populated(small);

    expect(started.map(isGone)).toEqual([true]);
    expect(started[0]?.spawnargs).toContain('--ignored');
    expect(projection.resourceRealizations.map(({ path }) => path)).toContain('out/built.txt');
  });

  it('leaves no process and no unhandled rejection when the derivation fails first', async () => {
    const started = startedListings('endless');
    const failing: ExtentContributor = {
      id: 'a-planted-failure',
      kind: 'planted',
      stratum: 'base',
      readsBlobs: false,
      contribute: () => Promise.reject(new Error('planted')),
    };

    await expect(populated(large, failing)).rejects.toThrow('planted');

    expect(started.map(isGone)).toEqual([true]);
  });
});
