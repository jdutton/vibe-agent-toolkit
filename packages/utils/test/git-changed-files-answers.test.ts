/**
 * What `gitChangedFiles` makes of each answer git can give: a scripted git that answers as a healthy repository does but
 * for the one question a test changes. Asked in the root, it lists paths from there, and only `diff-tree` from the top.
 * Real repositories are in the integration suite.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DirectoryRefusal } from '../src/io/fs/fs-utils.js';
import { gitChangedFiles, type GitChangedFilesResult, isPartialClone } from '../src/io/git/git-changed-files.js';
import type { GitRunResult } from '../src/io/git/git-run.js';
import type { GitSnapshotOutcome } from '../src/io/git/git-snapshot.js';
import { safePath } from '../src/path-core.js';

import { gitSpawnFailure } from './test-helpers.js';

/** One answer: what git printed, or how it failed. A list is one for each time it is asked. */
type Said = string | Partial<GitRunResult>;
type Answer = Said | readonly Said[];
/** What is on disk: the list of cut-off commits, and the files by name from the root. Nothing else is there. */
interface Disk { readonly shallowFile: string | Uint8Array | undefined; readonly files: readonly string[] }

const TOP = safePath.resolve('/repository');
const ROOT = safePath.join(TOP, 'site');
const SHALLOW_AT = safePath.join(TOP, '.git/shallow');
const fake = vi.hoisted(() => ({
  git: new Map<string, unknown>(),
  asked: [] as string[],
  folds: false as boolean | undefined,
  refused: [] as unknown[],
  listing: [] as unknown,
  snapshot: {} as unknown,
  disk: { shallowFile: undefined, files: [] } as Disk,
}));

function answerTo(args: readonly string[], { cwd }: { readonly cwd?: string }): GitRunResult {
  const asked = args.join(' ');
  // The listing that says which path a failed snapshot stopped at is of the whole repository.
  if (cwd !== (asked === LISTED ? TOP : ROOT)) throw new Error(`Git was asked in ${String(cwd)}: ${asked}`);
  fake.asked.push(asked);
  const held = fake.git.get(asked) as Answer | undefined;
  const answer = Array.isArray(held) ? (held as Said[])[fake.asked.filter((each) => each === asked).length - 1] : held as Said | undefined;
  if (answer === undefined) throw new Error(`Nobody said what git answers to: ${asked}`);
  return typeof answer === 'string' ? { ok: true, status: 0, stdout: answer, stderr: '' } : { ok: false, status: 1, stdout: '', stderr: '', ...answer };
}
const absent = (): never => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };

vi.mock('../src/io/git/git-run.js', async (original) => ({
  ...await original<object>(),
  runGit: answerTo,
  runGitBytes: (args: readonly string[], options: { readonly cwd?: string }) => {
    const answer = answerTo(args, options);
    return { ...answer, stdout: Buffer.from(answer.stdout) };
  },
}));
vi.mock('../src/io/git/git-utils.js', async (original) => ({
  ...await original<object>(),
  gitLsOthers: ({ unreadable }: { unreadable: { degrade: (refusal: unknown) => void } }) => {
    for (const each of fake.refused) unreadable.degrade(each);
    return fake.listing;
  },
}));
vi.mock('../src/io/git/git-snapshot.js', async (original) => ({ ...await original<object>(), gitTreeSnapshot: () => fake.snapshot }));
vi.mock('../src/io/fs/case-rule.js', async (original) => ({ ...await original<object>(), probeCaseFolding: () => fake.folds }));
vi.mock('../src/io/fs/path-io.js', async (original) => ({ ...await original<object>(), normalizePath: (path: string) => path }));
vi.mock('../src/io/fs/primitives.js', async (original) => {
  const actual = await original<{ outside: object }>();
  return {
    ...actual,
    lstatSync: (path: string) => (fake.disk.files.some((name) => path === safePath.join(ROOT, name)) ? {} : absent()),
    outside: { ...actual.outside, readFileSync: (_purpose: string, path: string) => (fake.disk.shallowFile === undefined || path !== SHALLOW_AT ? absent() : Buffer.from(fake.disk.shallowFile)) },
  };
});

const PREFIX = 'rev-parse --is-inside-work-tree --show-prefix';
const HEAD = 'rev-parse --verify --quiet HEAD^{commit}';
const BASE = 'rev-parse --verify --quiet main^{commit}';
const IS_SHALLOW = 'rev-parse --is-shallow-repository';
const MERGE_BASE = 'merge-base --all b1 HEAD';
const IGNORE_CASE = 'config --type=bool --get core.ignorecase';
const IS_SPARSE = 'config --type=bool --get core.sparseCheckout';
const FLAGS = 'ls-files -v -z';
const COLLAPSED = 'ls-files --sparse -s -z';
/** Every path of the repository, each read to say which one a failed snapshot could not. */
const LISTED = 'ls-files -z --cached --others --exclude-standard';
const DIFF = 'diff-tree -r -M -l0 --name-status -z m1 tree1';
const SHALLOW_FILE = 'rev-parse --path-format=absolute --git-path shallow';
const SHALLOW_FILE_BEFORE_2_31 = 'rev-parse --git-path shallow';
const BETWEEN = 'rev-list HEAD b1 --not m1';
const PARTIAL = 'config --get extensions.partialClone';
const PROMISOR = String.raw`config --get-regexp ^remote\..*\.promisor$`;

const HEALTHY: Readonly<Record<string, Answer>> = {
  [PREFIX]: 'true\nsite/\n', [HEAD]: 'h1', [BASE]: 'b1', [IS_SHALLOW]: 'false', [MERGE_BASE]: 'm1', [IGNORE_CASE]: 'true', [FLAGS]: 'H a.md\0',
  [DIFF]: 'M\0site/a.md\0A\0elsewhere.md\0', [PARTIAL]: {}, [PROMISOR]: {}, [LISTED]: '',
};
/** A shallow clone whose one cut-off commit is `cut`, between no two tips. */
const SHALLOW: Readonly<Record<string, Answer>> = { [IS_SHALLOW]: 'true', [SHALLOW_FILE]: SHALLOW_AT, [BETWEEN]: 'h1\nh0\n' };
const SNAPSHOT = { ok: true, hash: 'tree1', repositoryRoot: TOP, entries: [] } satisfies GitSnapshotOutcome;
const ANSWERED = { ok: true, baseCommit: 'm1', files: [{ path: 'a.md', status: 'modified', oldPath: null, similarity: null }] };
const NO_GIT = gitSpawnFailure('ETIMEDOUT');

beforeEach(() => {
  Object.assign(fake, { git: new Map(Object.entries(HEALTHY)), asked: [], folds: false, refused: [], listing: [], snapshot: SNAPSHOT, disk: { shallowFile: 'cut\n', files: ['a.md', 'b.md'] } });
});

function changed(answers: Readonly<Record<string, Answer>> = {}, base = 'main'): GitChangedFilesResult {
  for (const [asked, answer] of Object.entries(answers)) fake.git.set(asked, answer);
  return gitChangedFiles({ root: ROOT, base });
}
/** Expects no answer, whose fault that is, and words of the reason. */
function expectRefused(result: GitChangedFilesResult, kind: string, ...words: readonly string[]): void {
  expect(result).toMatchObject({ ok: false, kind });
  for (const each of words) expect('reason' in result && result.reason).toContain(each);
}

describe('the files a change touched', () => {
  it('are those under the root, from the merge base', () => {
    expect(changed()).toStrictEqual(ANSWERED);
  });

  it.each<readonly [string, string, Record<string, Answer>, string, readonly string[]]>([
    ['git stops at the first question', 'main', { [PREFIX]: NO_GIT }, 'git-failed', ['did not finish']],
    ['the root is in no repository', 'main', { [PREFIX]: { status: 128, stderr: 'fatal: not a git repository' } }, 'repository', ['is not inside a git working tree', 'git said: fatal: not a git repository']],
    ['the repository is bare', 'main', { [PREFIX]: 'false\n\n' }, 'repository', ['is not inside a git working tree']],
    ['nothing is committed', 'main', { [HEAD]: {} }, 'repository', ['has no commits yet']],
    ['git stops as it is asked for HEAD', 'main', { [HEAD]: NO_GIT }, 'git-failed', ['did not finish']],
    ['the base is an option', '--all', {}, 'base', ['is not a ref']],
    ['the base names no commit', 'main', { [BASE]: {} }, 'base', ['does not name a commit', 'git fetch origin']],
    ['git stops as it is asked for the base', 'main', { [BASE]: NO_GIT }, 'git-failed', ['did not finish']],
    ['git does not say whether the clone is shallow', 'main', { [IS_SHALLOW]: '--is-shallow-repository' }, 'git-failed', ['not true or false']],
    ['git stops as it is asked that', 'main', { [IS_SHALLOW]: NO_GIT }, 'git-failed', ['did not finish']],
    ['the two share no history', 'main', { [MERGE_BASE]: {} }, 'base', ['shares no history with HEAD']],
    ['the merge base cannot be read', 'main', { [MERGE_BASE]: { stderr: 'fatal: bad object' } }, 'repository', ['git merge-base failed', 'fatal: bad object']],
    ['git stops as it is asked for the merge base', 'main', { [MERGE_BASE]: NO_GIT }, 'git-failed', ['did not finish']],
    ['the flags cannot be listed', 'main', { [FLAGS]: { stderr: 'fatal: index file corrupt' } }, 'repository', ['git ls-files failed', 'index file corrupt']],
    ['the list of flags is cut short', 'main', { [FLAGS]: 'H a.md' }, 'repository', ['does not end in NUL']],
    ['the diff cannot be read', 'main', { [DIFF]: { stderr: 'fatal: unable to read tree' } }, 'repository', ['git diff-tree failed', 'unable to read tree']],
    ['the diff is none git writes', 'main', { [DIFF]: 'X\0a\0' }, 'repository', ['unknown status']],
  ])('are unknown, with whose fault it is, when %s', (_what, base, answers, kind, words) => {
    expectRefused(changed(answers, base), kind, ...words);
  });

  it('are unknown by the repository, not the base, when HEAD cannot be resolved after the base could not', () => {
    expectRefused(changed({ [BASE]: {}, [HEAD]: ['h1', { stderr: 'fatal: bad ref' }] }), 'repository', 'cannot resolve HEAD either', 'fatal: bad ref', 'git fsck');
  });
});

describe('a diff that fails in a partial clone', () => {
  const FAILED = { [DIFF]: { stderr: 'fatal: unable to read' } };
  /** Expects git's own words for why, and nothing of a partial clone. */
  const expectFailedDiffAlone = (): void => {
    const result = changed(FAILED);
    expectRefused(result, 'repository', 'git diff-tree failed', 'unable to read');
    expect(result).not.toMatchObject({ reason: expect.stringContaining('partial clone') as string });
  };

  it.each([[{ [PARTIAL]: 'origin' }], [{ [PROMISOR]: 'remote.origin.promisor true' }]])('says to fetch what is not there: %j', (clone) => {
    expectRefused(changed({ ...FAILED, ...clone }), 'repository', 'unable to read', 'This is a partial clone', 'git fetch --refetch');
  });

  it('does not say so of a whole one, nor where git does not say', () => {
    expect(isPartialClone(ROOT)).toBe(false);
    expectFailedDiffAlone();
    fake.git.set(PROMISOR, { status: 128, stderr: 'fatal: bad config' });
    expect(isPartialClone(ROOT)).toBeUndefined();
    expectFailedDiffAlone();
  });
});

describe('a shallow clone', () => {
  it('answers when no commit between the merge base and a tip is cut off', () => {
    expect(changed(SHALLOW)).toStrictEqual(ANSWERED);
  });

  it('answers when it is deepened in the meantime', () => {
    fake.disk = { ...fake.disk, shallowFile: undefined };
    expect(changed({ ...SHALLOW, [IS_SHALLOW]: ['true', 'false'] })).toStrictEqual(ANSWERED);
  });

  it('asks an older git for the list, which knows no absolute path', () => {
    expect(changed({ ...SHALLOW, [SHALLOW_FILE]: '--path-format=absolute\n../.git/shallow', [SHALLOW_FILE_BEFORE_2_31]: '../.git/shallow' })).toStrictEqual(ANSWERED);
    expect(fake.asked).toContain(SHALLOW_FILE_BEFORE_2_31);
  });

  it.each<readonly [string, Record<string, Answer>, string | Uint8Array | undefined, string, readonly string[]]>([
    ['a commit between is cut off', {}, 'h0\n', 'repository', ['commit h0 between the merge base and a tip is cut off', 'git fetch --deepen']],
    ['the two never meet in it', { [MERGE_BASE]: '' }, '', 'repository', ['This is a shallow clone', 'so there is no merge base']],
    ['its list is not there', {}, undefined, 'repository', ['its boundary list is not at']],
    ['its list is no text', {}, Uint8Array.of(0xff), 'repository', ['cannot be read']],
    ['git does not say where its list is', { [SHALLOW_FILE]: {}, [SHALLOW_FILE_BEFORE_2_31]: { stderr: 'fatal: no' } }, '', 'repository', ['git rev-parse --git-path failed', 'fatal: no']],
    ['git stops as it is asked where', { [SHALLOW_FILE]: NO_GIT }, '', 'git-failed', ['did not finish']],
    ['the commits between cannot be listed', { [BETWEEN]: { stderr: 'fatal: bad revision' } }, 'x\n', 'repository', ['git rev-list failed', 'bad revision']],
  ])('has no answer when %s', (_what, answers, shallowFile, kind, words) => {
    fake.disk = { ...fake.disk, shallowFile };
    expectRefused(changed({ ...SHALLOW, ...answers }), kind, ...words);
  });
});

describe('a file that git is told not to read', () => {
  it('hides nothing when it is only assumed unchanged, or is on disk and no folder is collapsed', () => {
    expect(changed({ [FLAGS]: 'h gone.md\0S b.md\0', [COLLAPSED]: '100644 1 0\tb.md\0' })).toStrictEqual(ANSWERED);
  });

  it.each<readonly [string, Record<string, Answer>, readonly string[]]>([
    ['is on disk beside a collapsed folder', { [FLAGS]: 'S a.md\0s b.md\0', [COLLAPSED]: '040000 1 0\tfar/\0' }, ['sparse index', '2 file(s) flagged', 'assume-unchanged and skip-worktree']],
    ['is gone from disk', { [FLAGS]: 'S gone.md\0', [IS_SPARSE]: {} }, ['is marked skip-worktree in', 'Clear the flag', '--no-skip-worktree --']],
    ['is gone, with both flags', { [FLAGS]: 's gone.md\0', [IS_SPARSE]: 'false' }, ['skip-worktree and assume-unchanged', 'Clear the flags', '--no-skip-worktree --no-assume-unchanged']],
    ['is on disk and git does not say what is collapsed', { [FLAGS]: 'S a.md\0', [COLLAPSED]: { stderr: 'usage: git ls-files' } }, ['git ls-files --sparse -s -z failed', 'usage']],
    ['is on disk and the list of folders is cut short', { [FLAGS]: 'S a.md\0', [COLLAPSED]: '040000' }, ['git ls-files --sparse', 'does not end in NUL']],
  ])('leaves no answer when it %s', (_what, answers, words) => {
    expectRefused(changed(answers), 'repository', ...words);
  });

  it('is gone by design in a sparse checkout', () => {
    expect(changed({ [FLAGS]: 'S gone.md\0', [IS_SPARSE]: 'true' })).toStrictEqual(ANSWERED);
  });
});

describe('a disk that folds case', () => {
  it.each([true, undefined])('leaves no answer when git is told that it does not (probe: %s)', (folds) => {
    fake.folds = folds;
    expectRefused(changed({ [IGNORE_CASE]: 'false' }), 'repository', 'core.ignorecase is not true');
    expectRefused(changed({ [IGNORE_CASE]: NO_GIT }), 'git-failed', 'did not finish');
  });

  it('leaves no answer when the diff spells the root in another case', () => {
    fake.folds = true;
    expectRefused(changed({ [DIFF]: 'M\0Site/a.md\0' }), 'repository', 'another case or Unicode normalisation');
    expect(changed(HEALTHY)).toStrictEqual(ANSWERED);
  });
});

describe('a tree that git cannot read whole', () => {
  it('leaves no answer, by the first folder git cannot list and how many more there are', () => {
    const refusal = (directory: string): DirectoryRefusal => ({ kind: 'directory_unreadable', code: 'EACCES', directory, transient: false });
    fake.refused = [refusal(safePath.join(ROOT, 'locked')), refusal(safePath.join(ROOT, 'other'))];
    expectRefused(changed(), 'repository', 'locked', 'add it to .gitignore', 'and 1 more directories');
  });

  it('leaves no answer when it cannot be listed at all', () => {
    fake.listing = null;
    expectRefused(changed(), 'git-failed', 'gave no listing here');
  });

  it('leaves no answer when git takes no snapshot, in its words', () => {
    fake.snapshot = { ok: false, kind: 'not-taken', cwd: ROOT, repositoryRoot: TOP, attempt: { ok: false, status: 128, stdout: '', stderr: 'fatal: adding files failed' } };
    expectRefused(changed(), 'repository', 'adding files failed');
  });
});
