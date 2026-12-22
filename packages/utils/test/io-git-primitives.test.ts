/**
 * The git primitives count every git process they start: one `git.calls` naming the spawn, and the
 * io family's `io.process.spawns` and `io.place.git` (git's place is git by construction, never
 * classified from a path). The library and the hardened spawn are doubles: this tier starts no
 * process; the real spawns are counted end to end by the io primitives count integration test.
 *
 * The git io files start git only through these primitives, so one call of each lane (runGit, a
 * snapshot, an object reader) moves `git.calls` by exactly one: no spawn is counted twice.
 */

import { EventEmitter } from 'node:events';
import nodeFs from 'node:fs';
import { PassThrough } from 'node:stream';

import * as vvGit from '@vibe-validate/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal } from '../src/io/fs/path-io.js';
import { openGitObjectReaders } from '../src/io/git/git-object-reader.js';
import { runGit } from '../src/io/git/git-run.js';
import { gitTreeSnapshot } from '../src/io/git/git-snapshot.js';
import { loadGitignoreRules } from '../src/io/git/gitignore-checker.js';
import {
  executeGitCommand,
  getGitTreeSnapshot,
  GIT_MODE_GITLINK,
  GIT_MODE_SYMLINK,
  spawnGitObjectReader,
  stripGitEnv,
} from '../src/io/git/primitives.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { spawnHardenedAt } from '../src/io/process/spawn-hardened.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import {
  installGitSpawnLog,
  readGitSpawns,
  readWorkCounters,
  resetWorkCounterState,
  type WorkCounter,
} from '../src/work-counters.js';

import { measuredIo } from './helpers/io-delta.js';
import { useCanonicalTempRoot } from './test-helpers.js';

vi.mock('@vibe-validate/git', async (importOriginal) => ({
  ...(await importOriginal<typeof vvGit>()),
  executeGitCommand: vi.fn(() => ({ success: true, exitCode: 0, stdout: 'abc', stderr: '' })),
  getGitTreeSnapshot: vi.fn(() => null),
}));

vi.mock('../src/io/process/spawn-hardened.js', () => ({
  spawnHardenedAt: vi.fn(() => ({ pid: 1 })),
}));

/** The counters a git primitive moves. */
const GIT_SPAWN_COUNTERS: readonly WorkCounter[] = ['git.calls', 'io.process.spawns', 'io.place.git'];

/** Every counter that moved, with how far. */
function moved(): Record<string, number> {
  return Object.fromEntries(Object.entries(readWorkCounters()).filter(([, n]) => n !== 0));
}

/** One each of {@link GIT_SPAWN_COUNTERS}. */
function oneSpawn(): Record<string, number> {
  return Object.fromEntries(GIT_SPAWN_COUNTERS.map((name) => [name, 1]));
}

/** How far each of {@link GIT_SPAWN_COUNTERS} moved: the git lanes also probe the filesystem. */
function spawnCounters(): Record<string, number> {
  const counters = readWorkCounters();
  return Object.fromEntries(GIT_SPAWN_COUNTERS.map((name) => [name, counters[name]]));
}

/** A child double that answers nothing and closes when killed. */
function fakeChild(): EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number; kill: () => void } {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 1,
    kill: () => {
      child.emit('close', null, 'SIGTERM');
    },
  });
  return child;
}

describe('git primitives', () => {
  beforeEach(() => {
    resetWorkCounterState();
    installGitSpawnLog();
  });
  afterEach(() => {
    vi.clearAllMocks();
    resetWorkCounterState();
  });

  it('executeGitCommand counts one runGit spawn in its cwd, then runs the library call', () => {
    const result = executeGitCommand(['rev-parse', 'HEAD'], { cwd: '/repo', ignoreErrors: true });
    expect(result.stdout).toBe('abc');
    expect(vi.mocked(vvGit.executeGitCommand)).toHaveBeenCalledWith(['rev-parse', 'HEAD'], { cwd: '/repo', ignoreErrors: true });
    expect(moved()).toEqual(oneSpawn());
    expect(readGitSpawns()).toEqual([{ via: 'runGit', args: ['rev-parse', 'HEAD'], cwd: '/repo', phase: null }]);
  });

  it('executeGitCommand with no cwd names the current directory', () => {
    executeGitCommand(['status'], {});
    expect(readGitSpawns()[0]?.cwd).toBe(toForwardSlash(process.cwd()));
  });

  it('executeGitCommand counts the spawn even when the library call throws', () => {
    vi.mocked(vvGit.executeGitCommand).mockImplementationOnce(() => {
      throw new Error('git is not installed');
    });
    expect(() => executeGitCommand(['status'], { cwd: '/repo' })).toThrow('git is not installed');
    expect(moved()).toEqual(oneSpawn());
  });

  it('getGitTreeSnapshot counts one snapshot spawn with no args, and leaves git.snapshots to its caller', () => {
    expect(getGitTreeSnapshot({ cwd: '/repo' })).toBeNull();
    expect(vi.mocked(vvGit.getGitTreeSnapshot)).toHaveBeenCalledWith({ cwd: '/repo' });
    expect(moved()).toEqual(oneSpawn());
    expect(readGitSpawns()).toEqual([{ via: 'snapshot', args: [], cwd: '/repo', phase: null }]);
  });

  it('spawnGitObjectReader counts one objectReader spawn and starts it at place git through the hardened spawn', () => {
    const env = { GIT_NO_REPLACE_OBJECTS: '1' };
    const child = spawnGitObjectReader(['cat-file', '--batch-command'], { cwd: '/repo', env });
    expect(child).toEqual({ pid: 1 });
    expect(vi.mocked(spawnHardenedAt)).toHaveBeenCalledWith('git', 'git', ['cat-file', '--batch-command'], {
      cwd: '/repo',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // io.process.spawns and io.place.git for this spawn are the hardened spawn's to count, at place git.
    expect(moved()).toEqual({ 'git.calls': 1 });
    expect(readGitSpawns()).toEqual([{ via: 'objectReader', args: ['cat-file', '--batch-command'], cwd: '/repo', phase: null }]);
  });

  it('re-exports the library values git callers need, unchanged', async () => {
    const actual = await vi.importActual<typeof vvGit>('@vibe-validate/git');
    expect(GIT_MODE_SYMLINK).toBe(actual.GIT_MODE_SYMLINK);
    expect(GIT_MODE_GITLINK).toBe(actual.GIT_MODE_GITLINK);
    expect(stripGitEnv).toBe(actual.stripGitEnv);
  });
});

describe('the git lanes start git through the primitives, counted once', () => {
  const rootOf = useCanonicalTempRoot('io-git-lanes');

  beforeEach(() => {
    resetWorkCounterState();
    installGitSpawnLog();
  });
  afterEach(() => {
    vi.clearAllMocks();
    resetWorkCounterState();
  });

  it('one runGit moves git.calls, io.process.spawns and io.place.git by exactly one', () => {
    expect(runGit(['status'], { cwd: '/repo' }).ok).toBe(true);
    expect(vi.mocked(vvGit.executeGitCommand)).toHaveBeenCalledTimes(1);
    expect(moved()).toEqual(oneSpawn());
    expect(readGitSpawns()).toEqual([{ via: 'runGit', args: ['status'], cwd: '/repo', phase: null }]);
  });

  it('one snapshot moves git.calls, io.process.spawns and io.place.git by exactly one', () => {
    const root = rootOf();
    mkdirSyncReal(safePath.join(root, '.git'));
    vi.mocked(vvGit.getGitTreeSnapshot).mockReturnValueOnce({ hash: 'h', entries: [] } as unknown as ReturnType<typeof vvGit.getGitTreeSnapshot>);
    expect(gitTreeSnapshot({ cwd: root }).ok).toBe(true);
    expect(spawnCounters()).toEqual(oneSpawn());
    expect(readWorkCounters()['git.snapshots']).toBe(1);
    expect(readGitSpawns()).toEqual([{ via: 'snapshot', args: [], cwd: root, phase: null }]);
  });

  it('one object reader moves git.calls by exactly one and starts at place git', async () => {
    vi.mocked(spawnHardenedAt).mockReturnValueOnce(fakeChild() as unknown as ReturnType<typeof spawnHardenedAt>);
    const readers = openGitObjectReaders({ gitVersion: [2, 40] });
    const reading = readers.read('/repo', 'a'.repeat(40));
    await readers.close();
    await expect(reading).rejects.toThrow('the reader was closed');
    expect(vi.mocked(spawnHardenedAt)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawnHardenedAt).mock.calls[0]?.[0]).toBe('git');
    // The hardened spawn (a double here) counts io.process.spawns and io.place.git at place git.
    expect(moved()).toEqual({ 'git.calls': 1 });
    expect(readGitSpawns().map((spawn) => spawn.via)).toEqual(['objectReader']);
  });

  it('a gitignore check above a nested root reads every .gitignore and counts no unintended', () => {
    const repository = rootOf();
    const nested = safePath.join(repository, 'pkg');
    mkdirSyncReal(nested);
    nodeFs.writeFileSync(safePath.join(repository, '.gitignore'), 'above.md\n');
    nodeFs.writeFileSync(safePath.join(nested, '.gitignore'), 'below.md\n');
    const { answer: rules, delta } = withGivenRoot(nested, () => measuredIo(() => loadGitignoreRules(repository, nested)));
    expect(rules?.ignores('above.md')).toBe(true);
    expect(rules?.ignores('below.md')).toBe(true);
    // Both reads are counted, and the one above the nested root is not unintended.
    expect(delta['io.place.root']).toBeGreaterThan(0);
    expect(delta['io.place.unintended']).toBeUndefined();
  });
});
