/**
 * A run's content cache over a tree key's members: a member is keyed by its git object name with
 * no read and no hash, read from git's object store only when its bytes are asked for, refused by
 * its object's size, and a missing object refuses the run on every route. A run with no members reads
 * disk exactly as before.
 */

import { chmodSync, rmSync, truncateSync, writeFileSync } from 'node:fs';

import { isVatError, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import {
  GitObjectMissingError,
  GitObjectReadError,
  type GitMembers,
  gitMembersOf,
  type GitObjectReaders,
  gitSnapshotFailureOf,
  gitTreeKey,
  openGitObjectReaders,
} from '@vibe-agent-toolkit/utils/git';
import { __resetWorkCountersForTest, createTempDir, plantFiles, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeContentKey, type ContentKey, formatContentKey } from '../../src/content-key.js';
import { __closeParkedParseWorkersForTest } from '../../src/parse-pool.js';
import { NO_GIT_MEMBERS, POPULATION_PARSE_LIMITS, RunContentCache, type RunMembersSource } from '../../src/projection/content-cache.js';
import { populate } from '../../src/projection/merge.js';
import { collectRealization } from '../../src/projection/realizations.js';
import { type PopulationRun, withPopulationRun } from '../../src/projection/run-population.js';
import { testDecision } from '../../src/testing/test-content-key.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { dataStageOverCache } from '../helpers/data-stage-over-cache.js';
import { filesystemExtentRegistry } from '../helpers/filesystem-population.js';
import { git } from '../helpers/git-fixture.js';

const DOC = 'doc.md';
const LF_TEXT = 'line one\nline two\n';
const CRLF_TEXT = 'line one\r\nline two\r\n';

let dir: string;
let objects: GitObjectReaders;

/** The tree's members, or a failed test naming why git declined the key. */
function membersOf(root: string, readers: GitObjectReaders): GitMembers {
  const key = gitTreeKey({ cwd: root });
  if (!key.ok) throw new Error(`declined: ${gitSnapshotFailureOf(key).reason}`);
  const members = gitMembersOf(key, readers);
  if (members === null) throw new Error('no members');
  return members;
}

/** The fixture tree's members, over the test's readers, resolved at the cache's first ask. */
function treeMembers(): RunMembersSource {
  return { root: dir, resolve: () => membersOf(dir, objects) };
}

/** A committed repository holding `files`. */
function committed(files: Record<string, string>): void {
  git(dir, 'init', '-q');
  plantFiles(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

/** The checkout an autocrlf=true Windows clone has of {@link DOC}: CRLF on disk, LF in git. */
function autocrlfCheckout(): void {
  git(dir, 'init', '-q');
  git(dir, 'config', 'core.autocrlf', 'true');
  plantFiles(dir, { [DOC]: LF_TEXT });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  writeFileSync(safePath.join(dir, DOC), CRLF_TEXT);
}

/** The object name git gives `relative`'s file now. */
function oidOf(relative: string): string {
  return git(dir, 'hash-object', relative);
}

/**
 * A repository holding `kept` committed and `missing` untracked, its members resolved, and then
 * `missing`'s object pruned, as a `git gc` would prune a loose object the snapshot wrote.
 */
function prunedMember(missing: string, kept: string): { cache: RunContentCache; gone: string; kept: string } {
  committed({ [kept]: '# kept\n' });
  plantFiles(dir, { [missing]: '{"never": "committed"}\n' });
  const members = membersOf(dir, objects);
  const oid = oidOf(missing);
  rmSync(safePath.join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  return { cache: new RunContentCache({ root: dir, resolve: () => members }), gone: safePath.join(dir, missing), kept: safePath.join(dir, kept) };
}

/** The counters that say whether a path was read and hashed from disk, or read from git. */
function readCounts(): { read: number; hashed: number; gitRead: number; refused: number } {
  const counts = readWorkCounters();
  return {
    read: counts['content.read'],
    hashed: counts['content.hashed'],
    gitRead: counts['content.gitRead'],
    refused: counts['parse.refused.inputCap.read'],
  };
}

beforeEach(() => {
  dir = createTempDir('vat-run-content-members-');
  objects = openGitObjectReaders({});
  __resetWorkCountersForTest();
});

afterEach(async () => {
  await objects.close();
  removeTempDir(dir);
});

/** Require that opening the file refused each ask, and that no byte was read, from the disk or from git. */
async function expectOpenRefused(...asks: readonly (() => Promise<unknown>)[]): Promise<void> {
  for (const ask of asks) await expect(ask()).rejects.toMatchObject({ code: 'ENOENT', syscall: 'open' });
  expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 0, refused: 0 });
}

describe('RunContentCache over members', () => {
  it('keys a member by its object name with no disk read and no hash', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(treeMembers());

    const key = await cache.key(testDecision(safePath.join(dir, DOC), 'markdown'));

    expect(key).toBe(formatContentKey({ parserKind: 'markdown', keyKind: 'git-sha1', hex: oidOf(DOC) }));
    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 0, refused: 0 });
  });

  it('reads a member\'s bytes from git under the member key, not the working tree\'s', async () => {
    autocrlfCheckout();
    const cache = new RunContentCache(treeMembers());
    const path = safePath.join(dir, DOC);

    const key = await cache.key(testDecision(path, 'markdown'));
    const keyed = await cache.read(testDecision(path, 'markdown'));

    expect(keyed.key).toBe(key);
    expect(keyed.content).toBe(LF_TEXT);
    expect(keyed.byteLength).toBe(LF_TEXT.length);
    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 1, refused: 0 });
  });

  it('holds no member\'s text once its read settles, and answers a later ask the same from git, never from disk', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(treeMembers());
    const path = safePath.join(dir, DOC);

    const first = await cache.read(testDecision(path, 'markdown'));
    expect(cache.stats).toMatchObject({ entries: 0, bytesHeld: 0 });
    writeFileSync(path, 'rewritten during the run\n');

    await expect(cache.read(testDecision(path, 'markdown'))).resolves.toStrictEqual(first);
    expect(cache.stats).toMatchObject({ entries: 0, bytesHeld: 0 });
    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 2, refused: 0 });
  });

  it('holds the text of a file git does not hold, whose bytes nothing else could give again', async () => {
    committed({ [DOC]: LF_TEXT, '.gitignore': 'ignored.md\n', 'ignored.md': '# ignored\n' });
    const cache = new RunContentCache(treeMembers());
    const ignored = safePath.join(dir, 'ignored.md');

    await cache.read(testDecision(safePath.join(dir, DOC), 'markdown'));
    const first = await cache.read(testDecision(ignored, 'markdown'));
    writeFileSync(ignored, 'rewritten during the run\n');

    expect(await cache.read(testDecision(ignored, 'markdown'))).toBe(first);
    expect(cache.stats).toMatchObject({ entries: 1, bytesHeld: '# ignored\n'.length });
    expect(readCounts()).toStrictEqual({ read: 1, hashed: 1, gitRead: 1, refused: 0 });
  });

  it('gives a member\'s undecoded bytes with its read, each time, though it holds neither', async () => {
    const bytes = Buffer.from('\uFEFF# marked\n', 'utf-8');
    git(dir, 'init', '-q');
    writeFileSync(safePath.join(dir, DOC), bytes);
    git(dir, 'add', '-A');
    const cache = new RunContentCache(treeMembers());

    for (const ask of ['first', 'second']) {
      const read = await cache.readWithBytes(testDecision(safePath.join(dir, DOC), 'markdown'));
      expect(Buffer.from(read.bytes ?? []).equals(bytes), ask).toBe(true);
      expect(read.keyed.content, ask).toBe('# marked\n');
    }
    expect(cache.stats).toMatchObject({ entries: 0, bytesHeld: 0 });
  });

  it('reads one object once for the lanes that ask for it together, at every path that holds it', async () => {
    committed({ 'a/package.json': LF_TEXT, 'b/tsconfig.json': LF_TEXT });
    const cache = new RunContentCache(treeMembers());

    const [first, second] = await Promise.all([
      cache.read(testDecision(safePath.join(dir, 'a/package.json'), 'none')),
      cache.read(testDecision(safePath.join(dir, 'b/tsconfig.json'), 'none')),
    ]);

    expect(second).toBe(first);
    expect(second.content).toBe(LF_TEXT);
    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 1, refused: 0 });
  });

  it('refuses an oversize member by its object\'s size, reading no object, counted once', async () => {
    git(dir, 'init', '-q');
    const big = safePath.join(dir, 'big.md');
    writeFileSync(big, '');
    truncateSync(big, POPULATION_PARSE_LIMITS.inputBytes + 1);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    const cache = new RunContentCache(treeMembers());

    await expect(cache.key(testDecision(big, 'markdown'))).rejects.toMatchObject({ limit: 'inputBytes' });
    await expect(cache.read(testDecision(big, 'markdown'))).rejects.toMatchObject({ limit: 'inputBytes' });
    await expect(cache.key(testDecision(big, 'markdown'))).rejects.toMatchObject({ limit: 'inputBytes' });

    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 0, refused: 1 });
    // A kind no parser reads is never held to the cap: its key is the object name.
    await expect(cache.key(testDecision(big, 'none'))).resolves.toBe(`none.git-sha1.${oidOf('big.md')}`);
  });

  // Every route that meets a missing object refuses the run the same way: the error reaches the
  // command, which refuses it INPUT_UNREADABLE (`command-refusal.ts`). No route classes it as a
  // filesystem fault: no fault class is true of it, and "the file is gone" would be false.
  it('asks git the size of no member the store holds facts of, and still opens and admits each', async () => {
    const held = 'held.md';
    const oversize = 'oversize.md';
    committed({ [held]: LF_TEXT, [DOC]: '# new to the store\n', [oversize]: '# held past the cap\n', 'sub/other.md': '# elsewhere\n' });
    const cache = new RunContentCache(treeMembers());
    const markdownKey = (path: string): ContentKey => formatContentKey({ parserKind: 'markdown', keyKind: 'git-sha1', hex: oidOf(path) });
    const asked: (readonly ContentKey[])[] = [];
    await cache.learnSizes(safePath.join(dir, 'sub'), () => 'markdown', (keys) => { asked.push(keys); return Promise.resolve(new Map()); });
    await cache.learnSizes(dir, () => 'markdown', () => Promise.resolve(new Map([
      [markdownKey(held), LF_TEXT.length],
      [markdownKey(oversize), POPULATION_PARSE_LIMITS.inputBytes + 1],
    ])));

    expect(asked, 'only the members under the root asked about').toStrictEqual([[markdownKey('sub/other.md')]]);
    expect(await cache.key(testDecision(safePath.join(dir, held), 'markdown'))).toBe(markdownKey(held));
    await expect(cache.key(testDecision(safePath.join(dir, oversize), 'markdown')), 'refused by its stored size').rejects.toThrow();
    expect(readWorkCounters()['content.gitSized'], 'neither held object is sized').toBe(0);
    await cache.key(testDecision(safePath.join(dir, DOC), 'markdown'));
    expect(readWorkCounters()['content.gitSized'], 'the new one is').toBe(1);
    expect(readWorkCounters()['fs.stat'], 'one open per file, held or not').toBe(3);
  });

  it('learns nothing with no members: a file read from disk is sized by its bytes', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    await cache.learnSizes(dir, () => 'markdown', () => Promise.reject(new Error('the store was asked')));

    expect(await cache.key(testDecision(safePath.join(dir, DOC), 'markdown'))).toBe(computeContentKey(Buffer.from(LF_TEXT), 'markdown'));
  });

  it('refuses the run when a member\'s object is missing, keying it eagerly', async () => {
    const { cache, gone, kept } = prunedMember('gone.md', 'kept.md');
    const context = { root: dir, extentId: 'git', contentCache: cache };

    await expect(collectRealization(gone, 'gone', context)).rejects.toSatisfy((error) => isVatError(error, GitObjectMissingError.code));
    expect(await collectRealization(kept, 'kept', context)).toMatchObject({ contentState: 'keyed' });
  });

  it('refuses the run when a member\'s object is missing, read by the data stage for a deferred route', async () => {
    const { cache, gone } = prunedMember('package.json', 'kept.md');
    const realization = await collectRealization(gone, 'gone', { root: dir, extentId: 'extent-1', contentCache: cache, contentDemand: 'deferred' });
    expect(realization.contentState).toBe('deferred');

    await expect(dataStageOverCache({
      root: dir,
      realizations: [realization],
      cache,
      demand: { tables: ['dataFiles'], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false },
      extractor: { rowSets: () => Promise.reject(new Error('nothing is extracted')) },
    })).rejects.toSatisfy((error) => isVatError(error, GitObjectMissingError.code));
  });

  // Root opens a 000 file anyway, and Windows has no mode bits to clear: neither can make one unreadable.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a member whose file cannot be opened now, as a disk read would, reading nothing', async () => {
    committed({ [DOC]: LF_TEXT });
    const path = safePath.join(dir, DOC);
    // The snapshot before the mode change: git's own `add` would open a file whose stat moved.
    const members = membersOf(dir, objects);
    chmodSync(path, 0o000);
    try {
      const cache = new RunContentCache({ root: dir, resolve: () => members });

      await expect(cache.key(testDecision(path, 'markdown'))).rejects.toMatchObject({ code: 'EACCES' });
      await expect(cache.read(testDecision(path, 'markdown'))).rejects.toMatchObject({ code: 'EACCES' });
      // One probe for both asks, and no byte read from disk or from git.
      expect(readWorkCounters()['fs.stat']).toBe(1);
      expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 0, refused: 0 });
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('refuses a member whose file is gone since the snapshot, though git still holds its bytes', async () => {
    committed({ [DOC]: LF_TEXT });
    const path = safePath.join(dir, DOC);
    const members = membersOf(dir, objects);
    rmSync(path);
    const cache = new RunContentCache({ root: dir, resolve: () => members });

    await expectOpenRefused(() => cache.key(testDecision(path, 'markdown')), () => cache.read(testDecision(path, 'markdown')));
  });

  it('reads and hashes from disk, exactly as before, with no members', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    const key = await cache.key(testDecision(safePath.join(dir, DOC), 'markdown'));

    expect(readCounts()).toStrictEqual({ read: 1, hashed: 1, gitRead: 0, refused: 0 });
    expect(cache.stats.misses).toBe(1);
    expect(key).toBe(computeContentKey(Buffer.from(LF_TEXT), 'markdown'));
  });

  it('fixes membership at the first ask: a file written after it keys from disk', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(treeMembers());

    await cache.key(testDecision(safePath.join(dir, DOC), 'markdown'));
    plantFiles(dir, { 'later.md': '# after the snapshot\n' });
    const key = await cache.key(testDecision(safePath.join(dir, 'later.md'), 'markdown'));

    expect(key).toBe(computeContentKey(Buffer.from('# after the snapshot\n'), 'markdown'));
  });
});

describe('RunContentCache stats over members', () => {
  it('counts each read of a member from git as a miss: it is held for none to be a hit', async () => {
    committed({ [DOC]: LF_TEXT });
    const cache = new RunContentCache(treeMembers());

    await cache.read(testDecision(safePath.join(dir, DOC), 'markdown'));
    await cache.read(testDecision(safePath.join(dir, DOC), 'markdown'));

    expect(readCounts()).toMatchObject({ read: 0, gitRead: 2 });
    expect(cache.stats).toMatchObject({ misses: 2, hits: 0, entries: 0 });
  });
});

describe('a population over a store', () => {
  it('learns of each member the store holds the size it has', async () => {
    const files = { [DOC]: LF_TEXT, 'other.md': '# caf\u00E9\n' };
    committed(files);
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const learned: Promise<ReadonlyMap<ContentKey, number>>[] = [];
    const { learnSizes } = RunContentCache.prototype;
    const spy = vi.spyOn(RunContentCache.prototype, 'learnSizes').mockImplementation(function counted(this: RunContentCache, root, kindOf, sizesOf) {
      return learnSizes.call(this, root, kindOf, (keys) => {
        const sizes = sizesOf(keys);
        learned.push(sizes);
        return sizes;
      });
    });
    try {
      for (const treeHash of ['first', 'second']) {
        await withPopulationRun({ root: dir, resolve: (readers) => membersOf(dir, readers) }, (run) =>
          populate({ root: dir, registry: filesystemExtentRegistry(), cache: { store, treeHash, treeUnchanged: () => true }, run }));
      }
    } finally {
      spy.mockRestore();
    }

    const [first, second] = await Promise.all(learned);
    expect(first?.size, 'an empty store holds none').toBe(0);
    const keyOf = (path: string): ContentKey => formatContentKey({ parserKind: 'markdown', keyKind: 'git-sha1', hex: oidOf(path) });
    expect(second).toEqual(new Map(Object.entries(files).map(([path, text]) => [keyOf(path), Buffer.byteLength(text)])));
  });
});

/** The thread starts of a population over `store`, and what it had parsed when it started the first. */
async function threadsOf(store: FakeFactStore | null, treeHash: string): Promise<{ readonly threads: number; readonly early: boolean }> {
  // A thread an earlier population parked would be taken up in place of a start.
  await __closeParkedParseWorkersForTest();
  const before = readWorkCounters()['io.process.threads'];
  const threads = (): number => readWorkCounters()['io.process.threads'] - before;
  let early = false;
  const registry = filesystemExtentRegistry();
  await withPopulationRun({ root: dir, resolve: (readers) => membersOf(dir, readers) }, (run) => {
    const { key } = run.content;
    run.content.key = (...asked): Promise<ContentKey> => {
      early ||= threads() > 0;
      return key.apply(run.content, asked);
    };
    return populate({ root: dir, registry, ...(store === null ? {} : { cache: { store, treeHash, treeUnchanged: () => true } }), run });
  });
  return { threads: threads(), early };
}

describe('a population that will parse', () => {
  it('starts its thread before it keys a file when a markdown member is new to the store, and only then', async () => {
    const neverContent = 'node_modules/dep/README.md';
    committed({ [DOC]: LF_TEXT, 'code.ts': 'export const n = 1;\n', [neverContent]: '# dep\n' });
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);

    expect(await threadsOf(store, 'first'), 'an empty store').toEqual({ threads: 1, early: true });
    writeFileSync(safePath.join(dir, 'code.ts'), 'export const n = 2;\n');
    expect(await threadsOf(store, 'no markdown changed'), 'the tracked node_modules holds markdown, which is never parsed').toEqual({ threads: 0, early: false });
    writeFileSync(safePath.join(dir, DOC), '# edited\n');
    expect(await threadsOf(store, 'markdown changed')).toEqual({ threads: 1, early: true });
    expect(await threadsOf(store, 'markdown changed'), 'a hit').toEqual({ threads: 0, early: false });
    writeFileSync(safePath.join(dir, DOC), '# edited with no store\n');
    expect(await threadsOf(null, 'no store'), 'no store is asked, so it waits for the parse').toEqual({ threads: 1, early: false });
  });
});

describe('withPopulationRun', () => {
  it('builds its members over its own readers, and closes them when the run ends', async () => {
    committed({ [DOC]: LF_TEXT });
    let held: PopulationRun | undefined;

    const content = await withPopulationRun({ root: dir, resolve: (readers) => membersOf(dir, readers) }, async (run) => {
      held = run;
      return (await run.content.read(testDecision(safePath.join(dir, DOC), 'markdown'))).content;
    });

    expect(content).toBe(LF_TEXT);
    expect(readCounts().gitRead).toBe(1);
    if (held === undefined) throw new Error('the run never ran');
    await expect(held.objects.read(dir, oidOf(DOC))).rejects.toSatisfy((error) => isVatError(error, GitObjectReadError.code));
  });
});

/** A committed file one byte past the run's cap, CRLF on disk and LF in git (autocrlf), and its path. */
function oversizeAutocrlfMember(): { path: string; gitText: string } {
  git(dir, 'init', '-q');
  git(dir, 'config', 'core.autocrlf', 'true');
  const gitText = 'x'.repeat(POPULATION_PARSE_LIMITS.inputBytes) + '\n';
  const path = safePath.join(dir, 'big.md');
  writeFileSync(path, gitText);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  writeFileSync(path, gitText.replace('\n', '\r\n'));
  return { path, gitText };
}

describe('RunContentCache.readPastCap', () => {
  it('reads a member past the cap from git, never from disk, and holds and keys nothing', async () => {
    const { path, gitText } = oversizeAutocrlfMember();
    const cache = new RunContentCache(treeMembers());
    await expect(cache.read(testDecision(path, 'markdown'))).rejects.toMatchObject({ limit: 'inputBytes' });

    expect(await cache.readPastCap(path)).toBe(gitText);
    expect(await cache.readPastCap(path)).toBe(gitText);

    expect(readCounts()).toStrictEqual({ read: 0, hashed: 0, gitRead: 2, refused: 1 });
    expect(cache.stats.entries).toBe(0);
  });

  it('refuses a member past the cap whose file is gone since the snapshot, though git still holds its bytes', async () => {
    const { path } = oversizeAutocrlfMember();
    const members = membersOf(dir, objects);
    rmSync(path);
    const cache = new RunContentCache({ root: dir, resolve: () => members });

    await expectOpenRefused(() => cache.readPastCap(path));
  });

  it('reads a non-member past the cap from disk, counted as a read, never hashed', async () => {
    const path = safePath.join(dir, 'big.md');
    const text = 'y'.repeat(POPULATION_PARSE_LIMITS.inputBytes + 1);
    writeFileSync(path, text);
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    expect(await cache.readPastCap(path)).toBe(text);

    expect(readCounts()).toStrictEqual({ read: 1, hashed: 0, gitRead: 0, refused: 0 });
    expect(cache.stats.entries).toBe(0);
  });
});
