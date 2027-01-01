/**
 * What may ship, decided over a disk and repositories held in memory: each combination of where a path's links lead and
 * what each repository on the way says of it. That real git and real links say so is for the integration suites.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LinkChainRefusedError } from '../src/errors/link-chain-refused.js';
import type { GitTracker } from '../src/io/git/git-tracker.js';
import type { Recorded } from '../src/io/git/git-utils.js';
import { shippingFindings, type ShippingRefusal, shippingRefusalText, type ShippingAnswer, type ShippingNamer, whetherEachShips, whetherShips } from '../src/io/git/may-ship.js';
import { safePath, toForwardSlash } from '../src/path-core.js';

const at = (path: string): string => safePath.resolve('/work', path);
const PROJECT = at('project');

interface Repository {
  /** What git lists, by path from the top; null for a repository git gives no listing of. */
  readonly files: Readonly<Record<string, Recorded>> | null;
  readonly ignored?: readonly string[];
}
interface World {
  /** Each link, and the absolute path it leads to. */
  readonly links: Readonly<Record<string, string>>;
  readonly repositories: Readonly<Record<string, Repository>>;
  /** Files on disk that no listing holds. */
  readonly others: readonly string[];
  /** Files a listing holds that are not on disk. */
  readonly gone: readonly string[];
  /** Folders whose `.git` the system does not show. */
  readonly unreadable: readonly string[];
  /** A name that ends git's whole answer about what is ignored. */
  readonly poison: string | undefined;
  /** Whether the disk takes either case of a name for one file. */
  readonly folds: boolean;
}

const held = vi.hoisted(() => ({ world: {} as World, known: [] as { clear(): void }[], asked: [] as string[][], listed: [] as string[] }));
const isUnder = (path: string, folder: string): boolean => path === folder || toForwardSlash(path).startsWith(`${folder}/`);
const coded = (code: string): Error => Object.assign(new Error(code), { code });

/** Where `path` leads, and each link on the way, as the disk of this world has it. */
function walked(path: string): { end: string; links: string[] } {
  const links: string[] = [];
  let end = path;
  for (let link = Object.keys(held.world.links).find((each) => isUnder(end, each)); link !== undefined; link = Object.keys(held.world.links).find((each) => isUnder(end, each))) {
    links.push(link);
    end = `${String(held.world.links[link])}${end.slice(link.length)}`;
  }
  return { end, links };
}
/** Every file on disk, by where it really is. */
const onDisk = (): string[] => [...held.world.others, ...Object.entries(held.world.repositories).flatMap(([top, { files }]) => Object.entries(files ?? {}).filter(([, recorded]) => recorded !== 'submodule').map(([path]) => `${top}/${path}`))].filter((path) => !held.world.gone.includes(path));

vi.mock('../src/io/fs/link-following.js', async (original) => ({
  ...await original<object>(),
  realpathNativeSync: (path: string) => walked(path).end,
  linksOnTheWay: (path: string) => {
    if (path.endsWith('/refused.md')) throw new LinkChainRefusedError(path, { kind: 'network', link: path, text: '//host/share' } as never);
    if (path.endsWith('/locked.md')) throw coded('EACCES');
    const { end, links } = walked(path);
    const files = onDisk();
    const isFolder = files.some((file) => file !== end && isUnder(file, end));
    return isFolder || files.includes(end) ? { links, end, isFolder } : undefined;
  },
}));
vi.mock('../src/io/git/git-root.js', async (original) => ({
  ...await original<object>(),
  clearedWithGitRoots: (...known: { clear(): void }[]) => { held.known.push(...known); },
  gitFolderOf: (folder: string) => walked(folder).end,
  gitRepositoryOf: (folder: string) => {
    const { end } = walked(folder);
    const tops = [...Object.keys(held.world.repositories), ...held.world.unreadable].filter((top) => isUnder(end, top)).sort((a, b) => b.length - a.length);
    const [real] = tops;
    if (real !== undefined && held.world.unreadable.includes(real)) throw Object.assign(new Error('EACCES'), { code: 'FS_FAULT', faultClass: 'refused' });
    return real === undefined ? null : { real, spelled: real };
  },
}));
vi.mock('../src/errors/fs-fault.js', async (original) => ({ ...await original<object>(), isFsFaultError: (error: unknown) => (error as { code?: unknown }).code === 'FS_FAULT' }));
vi.mock('../src/io/git/git-case-collision.js', async (original) => ({
  ...await original<object>(),
  // A disk that takes either case for one file numbers files by their name in lower case.
  lstatIdentity: (path: string) => ({ dev: 1n, ino: BigInt(`0x${Buffer.from(held.world.folds ? path.toLowerCase() : path).toString('hex')}`) }),
}));
vi.mock('../src/io/git/git-utils.js', async (original) => ({
  ...await original<object>(),
  gitLsRecorded: ({ cwd }: { cwd: string }) => {
    held.listed.push(cwd);
    const files = held.world.repositories[cwd]?.files;
    return files ? Object.entries(files).map(([path, recorded]) => ({ path, recorded })) : null;
  },
}));
vi.mock('../src/io/git/git-run.js', async (original) => ({
  ...await original<object>(),
  runGit: (args: readonly string[], { cwd, input }: { cwd: string; input: string }) => {
    const names = input.split('\0');
    held.asked.push([args.includes('--no-index') ? 'no-index' : 'index', ...new Set(names.map((name) => name.slice(cwd.length + 1)))]);
    if (names.includes(held.world.poison ?? '')) return { ok: false, status: 128, stdout: '', stderr: 'fatal' };
    const ignored = names.filter((name) => held.world.repositories[cwd]?.ignored?.some((each) => isUnder(name, `${cwd}/${each}`)));
    return { ok: ignored.length > 0, status: ignored.length > 0 ? 0 : 1, stdout: ignored.join('\0'), stderr: '' };
  },
}));

/** The project: a repository that tracks a document, ignores `dist`, and has one file nobody committed. */
const OWN: Repository = { files: { 'docs/a.md': 'file', 'new.md': 'untracked', 'docs/to-a.md': 'link' }, ignored: ['dist', 'docs/to-hidden.md'] };
function given(change: Partial<World>, own: Repository = OWN): void {
  held.world = { links: {}, others: [], gone: [], unreadable: [], poison: undefined, folds: false, ...change, repositories: { [PROJECT]: own, ...change.repositories } };
}
beforeEach(() => {
  for (const each of held.known) each.clear();
  Object.assign(held, { asked: [], listed: [] });
  given({});
});

const askedOf = (paths: readonly string[], namedBy: ShippingNamer = 'config', projectRoot = PROJECT, gitTracker?: GitTracker): ShippingAnswer[] => whetherEachShips(paths.map(at), { projectRoot, namedBy, gitTracker });
const ask = (path: string, namedBy?: ShippingNamer, projectRoot?: string): ShippingAnswer | undefined => askedOf([path], namedBy, projectRoot)[0];
const ships = (path: string): object => ({ from: at(path) });

describe('a path with no link on the way', () => {
  it('ships when the config names it, whatever git says', () => {
    given({ others: [at('project/dist/out.js')] });
    expect(ask('project/dist/out.js')).toStrictEqual(ships('project/dist/out.js'));
    expect(held.listed).toStrictEqual([]);
  });

  it('ships when a document names it, if git tracks it or it is a new file of the project', () => {
    expect(askedOf(['project/docs/a.md', 'project/new.md'], 'document')).toStrictEqual([ships('project/docs/a.md'), ships('project/new.md')]);
    // Of a project in a folder of its repository, a new file beside that folder is not.
    expect(ask('project/new.md', 'document', at('project/docs'))).toMatchObject({ why: 'untracked' });
  });

  it('is refused to a document that names an ignored one', () => {
    given({ others: [at('project/dist/out.js')] });
    expect(ask('project/dist/out.js', 'document')).toStrictEqual({ why: 'ignored', namedBy: 'document' });
  });

  it('is given back when nothing is there: its caller says so', () => {
    expect(ask('project/docs/gone.md', 'document')).toStrictEqual(ships('project/docs/gone.md'));
  });

  it("is refused when it is git's own", () => {
    given({ others: [at('project/.git/config')] });
    expect(ask('project/.git/config')).toStrictEqual({ why: 'git', namedBy: 'config' });
  });

  it('ships by a listing made before, and git is asked for none', () => {
    const gitTracker = { lists: () => true } as unknown as GitTracker;
    expect(askedOf(['project/docs/a.md'], 'document', PROJECT, gitTracker)).toStrictEqual([ships('project/docs/a.md')]);
    expect(held.listed).toStrictEqual([]);
  });

  it('ships in any case of its name where the disk takes that for the tracked file, and not where it is another file', () => {
    const own: Repository = { files: { 'dist/a.md': 'file' }, ignored: ['dist'] };
    given({ others: [at('project/dist/A.md')], folds: true }, own);
    expect(ask('project/dist/A.md', 'document')).toStrictEqual(ships('project/dist/A.md'));
    for (const each of held.known) each.clear();
    given({ others: [at('project/dist/A.md')] }, own);
    expect(ask('project/dist/A.md', 'document')).toMatchObject({ why: 'ignored' });
  });

  it.each<readonly [string, string, string]>([['its links are no path to follow', 'refused.md', 'outside'], ['the system will not show it', 'locked.md', 'unreadable']])('is refused when %s', (_what, name, why) => {
    expect(ask(`project/${name}`)).toMatchObject({ why });
  });
});

describe('a path through a link', () => {
  it('gives the file to read where git tracks what it leads to', () => {
    given({ links: { [at('project/docs/to-a.md')]: at('project/docs/a.md') } });
    expect(ask('project/docs/to-a.md')).toStrictEqual(ships('project/docs/a.md'));
    expect(ask('project/docs/to-a.md', 'document')).toStrictEqual(ships('project/docs/a.md'));
  });

  it('is refused where it leads to an ignored file, and says where that is', () => {
    given({ links: { [at('project/docs/to-a.md')]: at('project/dist/out.js') }, others: [at('project/dist/out.js')] });
    expect(ask('project/docs/to-a.md')).toStrictEqual({ why: 'ignored', namedBy: 'config', link: at('project/docs/to-a.md'), leadsTo: at('project/dist/out.js') });
  });

  it('is refused to a document when git ignores the link itself', () => {
    given({ links: { [at('project/docs/to-hidden.md')]: at('project/docs/a.md') } });
    expect(ask('project/docs/to-hidden.md', 'document')).toMatchObject({ why: 'ignored-link' });
    expect(ask('project/docs/to-hidden.md')).toStrictEqual(ships('project/docs/a.md'));
  });

  it('names the folder above that is the link', () => {
    given({ links: { [at('project/shared')]: at('project/dist') }, others: [at('project/dist/out.js')] });
    expect(ask('project/shared/out.js')).toMatchObject({ why: 'ignored', link: at('project/shared'), isLinkAbove: true });
  });

  it('shows nothing of where it leads outside the project', () => {
    given({ links: { [at('project/docs/to-a.md')]: at('elsewhere/secret.key') }, others: [at('elsewhere/secret.key')] });
    expect(ask('project/docs/to-a.md')).toStrictEqual({ why: 'outside', namedBy: 'config', link: at('project/docs/to-a.md') });
  });

  it('ships a folder when git tracks a file in it, and not one that holds only new files', () => {
    given({ links: { [at('project/to-docs')]: at('project/docs'), [at('project/to-drafts')]: at('project/drafts') } }, { files: { 'docs/a.md': 'file', 'drafts/b.md': 'untracked' } });
    expect(ask('project/to-docs', 'source')).toStrictEqual(ships('project/docs'));
    expect(ask('project/to-drafts', 'source')).toMatchObject({ why: 'untracked', leadsTo: at('project/drafts'), askGitIn: PROJECT });
  });

  it("is refused when a link on the way is git's own, wherever it leads", () => {
    given({ links: { [at('project/docs/to-a.md')]: at('project/.git/current'), [at('project/.git/current')]: at('project/docs/a.md') } });
    expect(ask('project/docs/to-a.md')).toMatchObject({ why: 'git' });
    expect(ask('project/.git/current')).toMatchObject({ why: 'git' });
  });

  it('is judged as if it were none when it is another name of the project', () => {
    given({ links: { [at('by-name')]: PROJECT }, others: [at('project/dist/out.js')] });
    expect(ask('by-name/dist/out.js', 'config', at('by-name'))).toStrictEqual(ships('by-name/dist/out.js'));
    expect(ask('by-name/dist/out.js', 'document', at('by-name'))).toMatchObject({ why: 'ignored' });
    // So is the other name of a project opened by its own.
    expect(ask('by-name/dist/out.js')).toStrictEqual(ships('by-name/dist/out.js'));
  });

  it('is refused between plain folders once it leaves the project', () => {
    held.world = { ...held.world, repositories: {}, links: { [at('project/to-b.md')]: at('project/b.md'), [at('project/to-c.md')]: at('c.md') }, others: [at('project/b.md'), at('c.md')] };
    expect(askedOf(['project/to-b.md', 'project/to-c.md'])).toMatchObject([ships('project/b.md'), { why: 'outside' }]);
  });
});

describe('a file of another repository', () => {
  const NESTED = at('project/nested');
  const withNested = (own: Repository, nested: Repository): void => { given({ repositories: { [NESTED]: nested } }, own); };

  it('ships when either repository tracks it, the project\'s asked first', () => {
    withNested({ files: { 'nested/x.md': 'file' } }, { files: { 'x.md': 'untracked' } });
    expect(ask('project/nested/x.md', 'document')).toStrictEqual(ships('project/nested/x.md'));
    expect(held.listed).toStrictEqual([PROJECT]);
  });

  it('ships when the nested one tracks it and the outer one knows nothing of it', () => {
    withNested({ files: {} }, { files: { 'x.md': 'file' } });
    expect(ask('project/nested/x.md', 'document')).toStrictEqual(ships('project/nested/x.md'));
  });

  it('is refused when nobody committed it there, by the repository to add it to', () => {
    withNested({ files: {} }, { files: { 'x.md': 'untracked' } });
    expect(ask('project/nested/x.md', 'document')).toStrictEqual({ why: 'untracked', namedBy: 'document', askGitIn: NESTED });
  });

  it('is refused through a link from this one', () => {
    given({ repositories: { [NESTED]: { files: { 'x.md': 'file' } } }, links: { [at('project/to-x.md')]: at('project/nested/x.md') } });
    expect(ask('project/to-x.md')).toMatchObject({ why: 'repository', leadsTo: at('project/nested/x.md') });
  });

  it('is refused in a submodule whose repository is not there, and asked of that repository where it is', () => {
    given({ others: [at('project/nested/x.md')] }, { files: { nested: 'submodule' } });
    expect(ask('project/nested/x.md', 'document')).toStrictEqual({ why: 'submodule', namedBy: 'document', askGitIn: NESTED });
    for (const each of held.known) each.clear();
    withNested({ files: { nested: 'submodule' } }, { files: { 'x.md': 'file' } });
    expect(ask('project/nested/x.md', 'document')).toStrictEqual(ships('project/nested/x.md'));
  });

  it('is refused where the system does not show whose it is', () => {
    given({ unreadable: [NESTED], others: [at('project/nested/x.md')] });
    expect(ask('project/nested/x.md', 'document')).toMatchObject({ why: 'no-answer', askGitIn: NESTED });
  });

  it('is refused where a repository between its own and the project is one the system does not show', () => {
    given({ unreadable: [NESTED], repositories: { [at('project/nested/inner')]: { files: { 'x.md': 'file' } } } });
    expect(ask('project/nested/inner/x.md', 'document')).toMatchObject({ why: 'no-answer' });
  });
});

describe('git that is asked', () => {
  it('gives no listing, so nothing is known', () => {
    given({ others: [at('project/docs/a.md')] }, { files: null });
    expect(ask('project/docs/a.md', 'document')).toStrictEqual({ why: 'no-answer', namedBy: 'document', askGitIn: PROJECT });
  });

  it('lists once, and is asked once about every path in no list', () => {
    given({ others: ['x', 'y'].map((name) => at(`project/dist/${name}.js`)) });
    askedOf(['project/dist/x.js', 'project/docs/a.md', 'project/dist/y.js'], 'document');
    askedOf(['project/dist/x.js'], 'document');
    expect(held.listed).toStrictEqual([PROJECT]);
    expect(held.asked).toStrictEqual([['index', 'dist/x.js', 'dist/y.js']]);
  });

  it('fails on one path, and answers about all the others', () => {
    const names = ['w', 'x', 'y', 'z'].map((name) => `project/dist/${name}.js`);
    given({ others: names.map(at), poison: at('project/dist/y.js') });
    expect(askedOf(names, 'document')).toMatchObject([{ why: 'ignored' }, { why: 'ignored' }, { why: 'no-answer' }, { why: 'ignored' }]);
  });

  it('gives no answer about a link a document names, which is refused though git tracks what it leads to', () => {
    const link = at('project/docs/to-hidden.md');
    given({ links: { [link]: at('project/docs/a.md') }, poison: link });
    expect(ask('project/docs/to-hidden.md', 'document')).toStrictEqual({ why: 'no-answer', namedBy: 'document', link, leadsTo: at('project/docs/a.md'), askGitIn: PROJECT });
  });

  it('is asked about the composed form of a name too, the one a pattern is written in', () => {
    const [onDiskName, composed] = ['docs/cafe\u0301.md', 'docs/caf\u00E9.md'];
    given({ others: [at(`project/${onDiskName}`)] }, { files: {}, ignored: [composed] });
    expect(ask(`project/${onDiskName}`, 'document')).toMatchObject({ why: 'ignored' });
    expect(held.asked).toStrictEqual([['index', onDiskName, composed]]);
  });

  it('is asked without its index about a file where that still holds a folder of its name', () => {
    given({ others: [at('project/dist')], gone: [at('project/dist/old.js')] }, { files: { 'dist/old.js': 'file' }, ignored: ['dist'] });
    expect(ask('project/dist', 'document')).toMatchObject({ why: 'ignored' });
    expect(held.asked).toStrictEqual([['no-index', 'dist']]);
  });
});

describe('what is said of a refusal', () => {
  const LINK = { link: at('project/to-it') };
  const said = (refusal: ShippingRefusal): string => shippingRefusalText(refusal, PROJECT);

  it.each<readonly [ShippingRefusal, string]>([
    [{ why: 'ignored', namedBy: 'document' }, 'is a file git ignores, so it does not ship. Add it under `files:` and link to its `dest:`, or remove the link.'],
    [{ why: 'untracked', namedBy: 'document', askGitIn: PROJECT }, "is a file that is not in git, nor among this project's own, so it does not ship. Add it to git in `.`."],
    [{ why: 'no-answer', namedBy: 'document', askGitIn: at('project/nested') }, 'is a file git gave no answer about, so it does not ship. Make `git status` work in `nested`. If its `.git` is a file that leads nowhere, as in a copy of a worktree or a submodule, leave that file out of the copy.'],
    [{ why: 'submodule', namedBy: 'document', askGitIn: at('project/nested') }, "is a file of a submodule whose own repository is not there, so it does not ship. Run `git submodule update --init nested`. If its files are now this project's own, run `git rm --cached nested`, then `git add nested`."],
    [{ why: 'unreadable', namedBy: 'config' }, 'is a file the system would not show, so it does not ship. Fix the permissions on the way to it.'],
    [{ why: 'ignored-link', namedBy: 'document', ...LINK, leadsTo: at('project/a.md') }, 'is reached by a symbolic link that git ignores, which nobody else has, so it does not ship. Link to `a.md` itself.'],
    [{ why: 'git', namedBy: 'pattern' }, "is one of git's own files, so it does not ship. Git's own files never ship. Narrow the pattern so it does not match it."],
    [{ why: 'untracked', namedBy: 'source', ...LINK, leadsTo: at('project/drafts'), askGitIn: PROJECT }, 'is reached by a symbolic link that leads to drafts, a folder git tracks no file in, so it does not ship. Point `source:` at a folder whose files are committed.'],
    [{ why: 'outside', namedBy: 'fixed', ...LINK, isLinkAbove: true }, 'is reached by a symbolic link that leads outside the project, so it does not ship. The link is the folder `to-it`. Use the real path, or put the whole folder where the link is.'],
  ])('says what it is and what to do: %j', (refusal, text) => {
    expect(said(refusal)).toBe(text);
  });

  it.each<readonly [ShippingNamer, string, string]>([
    ['config', 'Name `dist/x.js` itself.', 'Have your build copy the file into the project'],
    ['package', 'Have your build copy the file into the project', 'Have your build copy the file into the project'],
    ['pattern', 'narrow the pattern', 'narrow the pattern'],
    ['document', 'add `dist/x.js` under `files:`', 'have your build copy it into the project'],
    ['plugin', 'add `dist/x.js` under `files:`', 'have your build copy it into the project'],
    ['fixed', 'Put the file itself where the link is.', 'Put the file itself where the link is.'],
  ])('tells whoever named it by %s how to name the file, in the project and outside it', (namedBy, inside, outside) => {
    expect(said({ why: 'ignored', namedBy, ...LINK, leadsTo: at('project/dist/x.js') })).toContain(inside);
    expect(said({ why: 'outside', namedBy, ...LINK })).toContain(outside);
  });

  it('never gives the path of what is outside the project, nor sends anybody to its repository', () => {
    given({ links: { [at('project/to-it')]: at('elsewhere/secret.key') }, repositories: { [at('elsewhere')]: { files: { 'secret.key': 'untracked' } } } });
    const answer = whetherShips(at('project/to-it'), { projectRoot: PROJECT, namedBy: 'config' });
    if ('from' in answer) throw new Error('It ships');
    expect(said(answer)).toContain('outside the project');
    expect(said(answer)).not.toMatch(/elsewhere|secret/u);
  });
});

describe('what is said of many refused files', () => {
  const through = (namedBy: ShippingNamer, count: number, folder = 'shared'): { path: string; refusal: ShippingRefusal }[] =>
    Array.from({ length: count }, (_, index) => ({ path: at(`project/${folder}/${String(index)}.md`), refusal: { why: 'ignored', namedBy, link: at(`project/${folder}`), isLinkAbove: true } }));

  it('is one finding for a folder of git\'s own, by the folder', () => {
    const files = ['config', 'objects/aa'].map((name) => ({ path: at(`project/skill/.git/${name}`), refusal: { why: 'git', namedBy: 'plugin' } as const }));
    expect(shippingFindings(files, PROJECT)).toStrictEqual([
      { path: at('project/skill/.git'), text: "is git's own, so it does not ship. Git's own files never ship. Leave it out with the plugin's `exclude:`." },
    ]);
  });

  it('is one finding for more than five that a pattern finds through one link, and one each for five', () => {
    expect(shippingFindings(through('pattern', 5), PROJECT)).toHaveLength(5);
    expect(shippingFindings(through('pattern', 6), PROJECT)).toMatchObject([{ path: at('project/shared/0.md'), text: expect.stringMatching(/The same goes for 5 more files through the link shared\.$/u) as string }]);
    expect(shippingFindings([...through('pattern', 6), ...through('pattern', 6, 'other')], PROJECT)).toMatchObject([{ path: at('project/shared/0.md') }, { path: at('project/other/0.md') }]);
  });

  it('is one finding each for files the config names one by one', () => {
    expect(shippingFindings(through('config', 6), PROJECT)).toHaveLength(6);
  });
});
