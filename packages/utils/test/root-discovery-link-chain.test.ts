/**
 * The root-discovery walks (`findConfigFile`, `findNodeWorkspaceRoot`, `findProjectRoot`,
 * `gitFindRoot`) start inside CRAWLED trees — `vat audit` asks `findProjectRoot(dirname(skill))` for
 * every SKILL.md its walk finds — so each name they probe at a level (`vibe-agent-toolkit.config.yaml`,
 * `package.json`, `.git`) can be a link the tree's author planted. On Windows the kernel's follow of a
 * link to `\\host\share` is itself the leak (an SMB session offering the operator's NTLM credentials),
 * so every probe reads the link's chain by its text first and refuses a network hop before the kernel
 * is asked. The host flavor is bound to `win32` so the guard runs Windows semantics on every host; the
 * link text is a UNC path (on POSIX a legal relative name no kernel would send anywhere).
 *
 * The kernel is watched where every utils source reaches it: the fs primitives call each member on
 * the `node:fs` default object at call time, so a spy there sees every call. Every synchronous member
 * that follows a link is watched; `lstatSync` and `readlinkSync` read the link itself and are how the
 * guard reads the chain, so they are not.
 */
import fs from 'node:fs';

import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { LINK_CHAIN_REFUSED_CODE } from '../src/errors/errno-table.js';
import { normalizePath } from '../src/io/fs/path-io.js';
import { statSync } from '../src/io/fs/primitives.js';
import { assumeProjectRoot, findConfigFile, findNodeWorkspaceRoot, findProjectRoot, resetProjectRootCaches } from '../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../src/io/fs/symlink.js';
import { gitFindRoot, gitFolderOf, gitPathIn } from '../src/io/git/git-root.js';
import { whetherShips } from '../src/io/git/may-ship.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import { setupSyncTempDirSuite } from '../src/testing/temp-dir.js';

vi.mock('../src/io/fs/tree-change/link-chain.js', async (importOriginal) => ({ ...(await importOriginal<object>()), HOST_PATH_FLAVOR: 'win32' }));

const UNC = String.raw`\\attacker\share\c.yaml`;

/** The members that read a link itself rather than follow it: the guard's own chain reads. */
const LINK_READERS: ReadonlySet<string> = new Set(['lstatSync', 'readlinkSync']);

/** Every path the kernel was asked to follow, through any synchronous member, while the spies are on. */
function spyOnTheKernel(): { asked: () => string[]; restore: () => void } {
  const asked: string[] = [];
  const record = (member: string, path: unknown): void => {
    asked.push(`${toForwardSlash(String(path))} (${member})`);
  };
  const members = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const following = Object.keys(fs).filter((name) => name.endsWith('Sync') && !LINK_READERS.has(name) && typeof members[name] === 'function');
  const spies: Array<{ mockRestore: () => void }> = following.map((name) => {
    const real = members[name] as (...args: unknown[]) => unknown;
    return vi.spyOn(members, name).mockImplementation((...args: unknown[]) => (record(name, args[0]), real(...args)));
  });
  // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
  const realNative = fs.realpathSync.native;
  // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
  spies.push(vi.spyOn(fs.realpathSync, 'native').mockImplementation(((path: fs.PathLike) => (record('realpathSync.native', path), realNative(path))) as typeof fs.realpathSync.native));
  return { asked: () => [...asked], restore: () => { for (const spy of spies) spy.mockRestore() } };
}

/** `<scanned>/<name> -> \\attacker\share\c.yaml`; returns the link. */
function plant(scanned: string, name: string, skip: () => never): string {
  const cap = symlinkCapability() ?? skip();
  const link = safePath.join(scanned, name);
  createSymlink(cap, UNC, link, 'file');
  return link;
}

const refused = expect.objectContaining({ faultClass: 'refused', errno: LINK_CHAIN_REFUSED_CODE });

describe('root discovery never hands the kernel a planted link to a network path (win32 semantics)', () => {
  const suite = setupSyncTempDirSuite('root-discovery-link-chain');
  let scanned: string;
  let kernel: ReturnType<typeof spyOnTheKernel> | undefined;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    resetProjectRootCaches();
    const made = suite.getTempDir();
    scanned = safePath.join(toForwardSlash(normalizePath(made, { within: made })), 'scanned', 'sub');
    mkdirSyncReal(scanned, { recursive: true });
  });
  afterEach(() => {
    kernel?.restore();
    kernel = undefined;
    resetProjectRootCaches();
  });

  const walks: ReadonlyArray<readonly [string, string, (start: string) => unknown]> = [
    ['findConfigFile', 'vibe-agent-toolkit.config.yaml', findConfigFile],
    ['findProjectRoot (the config phase)', 'vibe-agent-toolkit.config.yaml', findProjectRoot],
    ['findProjectRoot (the git phase)', '.git', findProjectRoot],
    ['gitFindRoot', '.git', gitFindRoot],
    ['findNodeWorkspaceRoot', 'package.json', findNodeWorkspaceRoot],
  ];

  it.for(walks)(String.raw`%s refuses <scanned>/sub/%s -> \\attacker\share before the kernel is asked`, ([, name, walk], { skip }) => {
    const link = plant(scanned, name, skip);
    kernel = spyOnTheKernel();

    let thrown: unknown;
    try {
      walk(scanned);
    } catch (error: unknown) {
      thrown = error;
    }

    // The kernel first: a walk that followed the link and THEN refused would still have leaked.
    expect(kernel?.asked().filter((asked) => asked.startsWith(link)), 'paths the kernel was asked to follow').toEqual([]);
    expect(thrown).toEqual(refused);
  });

  it('a path asked of git goes by no planted link', ({ skip }) => {
    const link = plant(scanned, 'planted', skip);
    kernel = spyOnTheKernel();
    const asked = safePath.join(link, 'a.md');
    expect(gitPathIn(asked, safePath.join(scanned, 'another'))).toBe(asked);
    expect(kernel.asked().filter((path) => toForwardSlash(path).startsWith(link))).toEqual([]);
  });

  it('a project the user opened on a network path is asked about there, by the path typed too', ({ skip }) => {
    const mounted = plant(scanned, 'mounted', skip);
    // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
    const real = fs.realpathSync.native;
    // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
    const share = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((path: fs.PathLike) => (toForwardSlash(String(path)) === mounted ? '//server/share/project' : real(path))) as typeof fs.realpathSync.native);
    try {
      const folder = gitFolderOf(mounted);
      expect(folder).toBe('//server/share/project');
      expect(gitPathIn(safePath.join(mounted, 'docs', 'a.md'), folder)).toBe(safePath.join(folder, 'docs', 'a.md'));
    } finally {
      share.mockRestore();
    }
  });

  it('a link asked about for a bundle is outside the project, and is not followed', ({ skip }) => {
    const link = toForwardSlash(plant(scanned, 'planted', skip));
    kernel = spyOnTheKernel();
    const answers = (['document', 'config'] as const).map((namedBy) => whetherShips(link, { projectRoot: scanned, namedBy }));
    expect(answers).toEqual([{ why: 'outside', namedBy: 'document', byLink: true }, { why: 'outside', namedBy: 'config', byLink: true }]);
    expect(kernel.asked().filter((path) => toForwardSlash(path).startsWith(link))).toEqual([]);
  });

  it('findProjectRoot answers the directory a caller settled on after the refusal, until the memo is cleared', ({ skip }) => {
    plant(scanned, 'vibe-agent-toolkit.config.yaml', skip);
    assumeProjectRoot(scanned);
    expect(findProjectRoot(safePath.join(scanned, 'skills', 'one'))).toBe(scanned);
    resetProjectRootCaches();
    expect(() => findProjectRoot(scanned)).toThrow();
  });

  it('the watch sees a following call a utils primitive makes (positive control: the watch is not blind)', ({ skip }) => {
    // A local link, never the UNC one: on Windows following that is the leak itself.
    const cap = symlinkCapability() ?? skip();
    const link = safePath.join(scanned, 'local-link.yaml');
    createSymlink(cap, 'not-there.yaml', link, 'file');
    kernel = spyOnTheKernel();
    expect(() => statSync(link)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(kernel.asked()).toContain(`${link} (statSync)`);
  });

  it('follows a local link to a real config (positive control: the guard is not a blanket "absent")', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    fs.writeFileSync(safePath.join(scanned, 'real.yaml'), '{}\n');
    createSymlink(cap, 'real.yaml', safePath.join(scanned, 'vibe-agent-toolkit.config.yaml'), 'file');

    expect(findProjectRoot(scanned)).toBe(scanned);
    expect(findConfigFile(scanned)).toBe(safePath.join(scanned, 'vibe-agent-toolkit.config.yaml'));
  });
});
