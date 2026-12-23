/**
 * Unit tests for what `vat claude plugin install` refuses in a package's `vat.replaces` (and in
 * a skill name) before it plans anything: `readPackageJson` refuses a `vat.replaces` of the
 * wrong shape, and `assertSkillEntryName` a name that is not one path segment.
 *
 * What `vat.replaces` then removes is part of the install's one plan: pinned on a real
 * filesystem by `test/integration/plugin-install-transaction.integration.test.ts`, by
 * claude-marketplace's `planPackageInstall` tests, and by the fault matrix.
 */

import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { HOSTILE_NAMES, refuseAsyncFs, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { readPackageJson } from '../../../../src/commands/claude/plugin/helpers.js';
import { assertSkillEntryName } from '../../../../src/commands/claude/plugin/install.js';
import { TEXT_ENCODINGS } from '../../../helpers/encoded-json.js';

const scratch = tempDirTracker('vat-replaces-shape-');
afterEach(() => {
  scratch.cleanupAll();
});

describe('assertSkillEntryName', () => {
  it.each(HOSTILE_NAMES)('refuses %j and names the origin', (name) => {
    expect(() => assertSkillEntryName(name, 'SKILL.md name')).toThrow(/SKILL\.md name/);
  });

  it('returns a single-segment name unchanged', () => {
    expect(assertSkillEntryName('my-skill', 'x')).toBe('my-skill');
    expect(assertSkillEntryName('..cache', 'x')).toBe('..cache');
  });
});

const FROM = { side: 'source', label: 'The package directory' } as const;

/** A package directory whose package.json is `manifest`. */
function packageDir(manifest: string | Buffer): string {
  const dir = scratch.create();
  writeFileSync(safePath.join(dir, 'package.json'), manifest);
  return dir;
}

/** A package directory whose package.json declares `vat.replaces` as `replaces`. */
function packageWith(replaces: unknown): string {
  return packageDir(JSON.stringify({ name: '@test/pkg', version: '1.0.0', vat: { replaces } }));
}

describe('readPackageJson — vat.replaces shape', () => {
  it.each([
    ['a string flatSkills', { flatSkills: 'ab' }, 'vat.replaces.flatSkills'],
    ['a non-string flatSkills entry', { flatSkills: [123] }, 'vat.replaces.flatSkills.0'],
    ['a string plugins', { plugins: 'ab' }, 'vat.replaces.plugins'],
    ['an unknown key', { flatskills: ['ab'] }, 'flatskills'],
    ['a non-object', 'ab', 'vat.replaces'],
  ])('refuses %s as INPUT_UNREADABLE naming the package and the field', async (_label, replaces, field) => {
    const read = readPackageJson(packageWith(replaces), FROM);

    await expect(read).rejects.toMatchObject({ refusal: 'INPUT_UNREADABLE' });
    await expect(read).rejects.toThrow('@test/pkg');
    await expect(read).rejects.toThrow(field);
  });

  it('accepts the documented shape, and a package with no vat.replaces', async () => {
    await expect(readPackageJson(packageWith({ plugins: ['p'], flatSkills: ['s'] }), FROM)).resolves.toMatchObject({ vat: { replaces: { plugins: ['p'], flatSkills: ['s'] } } });
    await expect(readPackageJson(packageDir(JSON.stringify({ name: '@test/pkg', version: '1.0.0' })), FROM)).resolves.toMatchObject({ name: '@test/pkg' });
  });
});

describe('readPackageJson — the file itself', () => {
  it.each(TEXT_ENCODINGS)('reads one written in %s', async (_name, encode) => {
    await expect(readPackageJson(packageDir(encode('{"name":"@test/d\u00e9j\u00e0"}')), FROM)).resolves.toMatchObject({ name: '@test/d\u00e9j\u00e0' });
  });

  it('refuses a directory that holds none, naming what the user named', async () => {
    const read = readPackageJson(scratch.create(), FROM);
    await expect(read).rejects.toMatchObject({ refusal: 'INPUT_UNREADABLE' });
    await expect(read).rejects.toThrow('The package directory holds no package.json');
  });

  it('refuses one that is not JSON', async () => {
    await expect(readPackageJson(packageDir('{ not json'), FROM)).rejects.toMatchObject({ refusal: 'INPUT_UNREADABLE' });
  });

  // Classified here: only this read knows the file is the package's, wherever its link leads.
  it('refuses a directory in its place, and a read the OS refuses, on the side the package is on', async () => {
    const dir = scratch.create();
    mkdirSyncReal(safePath.join(dir, 'package.json'));
    await expect(readPackageJson(dir, FROM)).rejects.toMatchObject({ side: 'source', errno: 'EISDIR' });

    const refused = packageDir('{}');
    const restore = refuseAsyncFs('open', safePath.join(refused, 'package.json'), 'EACCES');
    try {
      await expect(readPackageJson(refused, FROM)).rejects.toMatchObject({ side: 'source', errno: 'EACCES' });
    } finally {
      restore();
    }
  });
});
