/**
 * What a staged skill source's identity promises: it is the hash of the very bytes staged, whatever
 * happens to the source, to the staging root or in another run meanwhile.
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';

import { FS_FAULT_CODE, isFsFaultError, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { type FaultFsSession, type FaultRule, installFaultFs, plantFiles, untracedFs } from '@vibe-agent-toolkit/utils/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { hashDirectory } from '../../src/skill-source/content-hash.js';
import { resolveNpmSource } from '../../src/skill-source/sources/npm-source.js';
import { resolvePathSource } from '../../src/skill-source/sources/path-source.js';
import { resolveVendoredSource } from '../../src/skill-source/sources/vendored-source.js';
import { SKILL_SOURCE_UNREADABLE_CODE } from '../../src/skill-source/stage.js';
import type { ResolvedSkillSource } from '../../src/skill-source/types.js';
import { useScratchTmpdir } from '../test-helpers.js';

import { useSkillSourceSuite } from './test-helpers.js';

// Staging removes what it replaces: every temp directory of these tests is under a scratch tree.
useScratchTmpdir('vat-scratch-identity-');
const suite = useSkillSourceSuite('vat-identity-');

const SOURCE = './plugin';
const SKILL_MD = 'SKILL.md';

/** A tree whose order, names and bytes a hash can get wrong: `-` sorts before `/`, upper case before lower. */
const FIXED_TREE = {
  [SKILL_MD]: '# fixed\r\n',
  'a/b.txt': 'nested',
  'a-b.txt': 'sorts before a/b.txt',
  'Zed.md': 'upper case first',
  '.hidden/x': '',
  '\u00E9.txt': 'caf\u00E9 \u{1F600}\0',
};
/** The hash of {@link FIXED_TREE}, recorded before staging hashed its own copy. Identities on disk hold such values: it never changes. */
const FIXED_HASH = '9e6a702f87f402fd6a47df44252207a33e89006a5bfe5b951dae6ffcf005bc60';

const source = (): string => safePath.join(suite.root, 'plugin');
const skillMd = (): string => safePath.join(source(), SKILL_MD);
const stagingRoot = (): string => suite.ctx.stagingRoot;
const resolveIt = (): Promise<ResolvedSkillSource> => resolvePathSource(SOURCE, suite.ctx);

/** Run `work` with fs calls under the suite root traced, and `faults` injected. */
async function traced<T>(faults: readonly FaultRule[], work: () => Promise<T>): Promise<{ value: T; calls: FaultFsSession['calls'] }> {
  const session = installFaultFs({ within: suite.root, faults });
  try {
    const value = await work();
    return { value, calls: session.calls };
  } finally {
    await session.settled();
    session.restore();
  }
}

/** A rule that fails nothing, and does `act` before the first call `when` takes. `done` says whether it did. */
function before(op: string | undefined, when: (path: string) => boolean, act: () => void): { rule: FaultRule; done: () => boolean } {
  let acted = false;
  const path = (at: string): boolean => {
    if (!acted && when(at)) {
      acted = true;
      untracedFs(act);
    }
    return false;
  };
  return { rule: { ...(op === undefined ? {} : { op }), path, errno: 'EIO' }, done: () => acted };
}

beforeEach(() => plantFiles(source(), FIXED_TREE));

describe('the identity of a staged source', () => {
  it('is the recorded hash of a fixed tree, for every kind that hashes its content', async () => {
    mkdirSyncReal(safePath.join(source(), 'empty'));
    plantFiles(safePath.join(suite.root, 'node_modules', 'fixed'), { 'package.json': '{}' });
    plantFiles(safePath.join(suite.root, 'node_modules', 'fixed', 'skill'), FIXED_TREE);

    const path = await resolveIt();
    const npm = await resolveNpmSource('fixed@1.0.0/skill', suite.ctx);
    const vendored = await resolveVendoredSource({ ...suite.ctx, vendoredDir: source() });

    expect(path.identity).toBe(`path:${FIXED_HASH}`);
    expect(npm.identity).toBe(`npm:fixed@1.0.0:${FIXED_HASH}`);
    expect(vendored.identity).toBe(`vendored:${FIXED_HASH}`);
    for (const { stagedDir } of [path, npm, vendored]) expect(await hashDirectory(stagedDir)).toBe(FIXED_HASH);
  });

  it('describes the staged bytes when the source is saved while it is staged', async () => {
    let read = false;
    const save = before(undefined, (at) => {
      if (at === skillMd()) read = true;
      return read && at.startsWith(stagingRoot()) && !at.endsWith(SKILL_MD);
    }, () => writeFileSync(skillMd(), '# saved meanwhile'));

    const { value, calls } = await traced([save.rule], resolveIt);

    expect(save.done()).toBe(true);
    expect(value.identity).toBe(`path:${await hashDirectory(value.stagedDir)}`);
    // Two reads of one file are two chances to see two contents.
    expect(calls.filter((call) => call.path === skillMd() && (call.op === 'open' || call.op === 'readFile'))).toHaveLength(1);
  });

  it('replaces a staged copy that was changed after it was staged', async () => {
    const first = await resolveIt();
    writeFileSync(safePath.join(first.stagedDir, SKILL_MD), 'edited');
    writeFileSync(safePath.join(first.stagedDir, 'added.txt'), 'added');

    const second = await resolveIt();

    expect(second.stagedDir).toBe(first.stagedDir);
    expect(await hashDirectory(second.stagedDir)).toBe(FIXED_HASH);
    expect(second.leftovers).toEqual([]);
    expect(readdirSync(stagingRoot())).toEqual([`path-${FIXED_HASH}`]);
  });
});

describe('a source that is itself a link', () => {
  it.for([
    ['npm', (): Promise<ResolvedSkillSource> => resolveNpmSource('linked@1.0.0', suite.ctx)],
    ['path', (): Promise<ResolvedSkillSource> => resolvePathSource('./node_modules/linked', suite.ctx)],
    ['vendored', (): Promise<ResolvedSkillSource> => resolveVendoredSource({ ...suite.ctx, vendoredDir: safePath.join(suite.root, 'node_modules', 'linked') })],
  ] as const)('stages what it points at (%s)', async ([, resolve], { skip }) => {
    const cap = symlinkCapability() ?? skip();
    writeFileSync(safePath.join(source(), 'package.json'), '{}');
    mkdirSyncReal(safePath.join(suite.root, 'node_modules'));
    createSymlink(cap, source(), safePath.join(suite.root, 'node_modules', 'linked'), 'dir');

    const { stagedDir } = await resolve();

    expect(await hashDirectory(stagedDir)).toBe(await hashDirectory(source()));
  });
});

describe('a source that cannot be staged', () => {
  it('leaves nothing in the staging root, and what was staged before as it was', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const { stagedDir } = await resolveIt();
    createSymlink(cap, SKILL_MD, safePath.join(source(), 'zz-link'), 'file');

    await expect(resolveIt()).rejects.toMatchObject({ code: SKILL_SOURCE_UNREADABLE_CODE });

    expect(readdirSync(stagingRoot())).toEqual([`path-${FIXED_HASH}`]);
    expect(await hashDirectory(stagedDir)).toBe(FIXED_HASH);
  });

  it('is an environment fault when the copy cannot take its name, and leaves no copy', async () => {
    const refused: FaultRule = { op: 'rename', path: (at) => at.startsWith(`${stagingRoot()}/.new-`), errno: 'EXDEV', everyTry: true };

    await expect(traced([refused], resolveIt)).rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'environment' });

    expect(readdirSync(stagingRoot())).toEqual([]);
  });
});

describe('two runs staging one source at once', () => {
  const staged = (): string => safePath.join(stagingRoot(), `path-${FIXED_HASH}`);
  /** Whether a call on `at` is the copy's move to its name. */
  const isCopy = (at: string): boolean => /\/\.new-[^/]+$/.test(at);

  it('replaces what the other run put there between the removal and the move', async () => {
    const other = before('rename', isCopy, () => plantFiles(staged(), { 'other.txt': 'from the other run' }));

    const { value } = await traced([other.rule], resolveIt);

    expect(other.done()).toBe(true);
    expect(await hashDirectory(value.stagedDir)).toBe(FIXED_HASH);
    expect(readdirSync(stagingRoot())).toEqual([`path-${FIXED_HASH}`]);
  });

  it('ends with the whole tree for every run, and no copy left over', async () => {
    const results = await Promise.all([resolveIt(), resolveIt()]);

    expect(new Set(results.map(({ identity }) => identity))).toEqual(new Set([`path:${FIXED_HASH}`]));
    expect(results.flatMap(({ leftovers }) => leftovers)).toEqual([]);
    expect(readdirSync(stagingRoot())).toEqual([`path-${FIXED_HASH}`]);
    expect(await hashDirectory(staged())).toBe(FIXED_HASH);
  });

  it('gives up when the name is taken every time, and leaves no copy', async () => {
    // Each rule fails one move onto the name, and there are more of them than tries.
    const taken = Array.from({ length: 20 }, (): FaultRule => ({ op: 'rename', path: (at) => at === staged(), errno: 'ENOTEMPTY' }));

    await expect(traced(taken, resolveIt)).rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'environment', errno: 'ENOTEMPTY' });

    expect(readdirSync(stagingRoot())).toEqual([]);
  });
});

it('resolves, and names as a leftover, a replaced copy the OS will not delete', async () => {
  const { stagedDir } = await resolveIt();
  const kept: FaultRule = { op: 'rm', path: (at) => at.endsWith('.previous'), errno: 'EBUSY' };

  const { value } = await traced([kept], resolveIt);

  expect(existsSync(stagedDir)).toBe(true);
  expect(value.leftovers).toHaveLength(1);
  expect(isFsFaultError(value.leftovers[0])).toBe(true);
  expect((value.leftovers[0] as Error).message).toContain(`.path-${FIXED_HASH}`);
});
