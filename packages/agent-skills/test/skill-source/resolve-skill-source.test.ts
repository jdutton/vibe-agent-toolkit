import { statSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { locateSkillSource, resolveSkillSource } from '../../src/skill-source/resolve-skill-source.js';
import { useScratchTmpdir } from '../test-helpers.js';

import { rejectionOf, setupSkillSourceTestSuite } from './test-helpers.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test (and every child
// a test spawns), so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-2-');

const suite = setupSkillSourceTestSuite('vat-dispatch-');

describe('resolveSkillSource dispatch', () => {
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('routes a { path } source', async () => {
    const local = safePath.join(suite.root, 'p');
    mkdirSyncReal(local);
    writeFileSync(safePath.join(local, 'SKILL.md'), '# p');
    const result = await resolveSkillSource({ path: './p' }, suite.ctx);
    expect(statSync(safePath.join(result.stagedDir, 'SKILL.md')).isFile()).toBe(true);
    expect(result.identity).toMatch(/^path:/);
  });

  it('routes a { vendored } source', async () => {
    const vend = safePath.join(suite.root, 'v');
    mkdirSyncReal(vend);
    writeFileSync(safePath.join(vend, 'SKILL.md'), '# v');
    const result = await resolveSkillSource({ vendored: true }, { ...suite.ctx, vendoredDir: vend });
    expect(result.identity).toMatch(/^vendored:/);
  });

  it('routes a { workspace } source via the supplied SKILL.md path map', async () => {
    const skillDir = safePath.join(suite.root, 'skills', 'bar');
    mkdirSyncReal(skillDir, { recursive: true });
    writeFileSync(
      safePath.join(skillDir, 'SKILL.md'),
      `---\nname: bar\ndescription: Dispatch routing coverage skill for resolveSkillSource workspace kind.\n---\n\n# bar\n`,
    );
    const result = await resolveSkillSource({ workspace: 'bar' }, suite.ctx, {
      workspaceSkillPaths: { bar: safePath.join(skillDir, 'SKILL.md') },
    });
    expect(result.identity).toMatch(/^workspace:bar:/);
  });

  it('throws when a { workspace } source has no SKILL.md path mapping', async () => {
    await expect(resolveSkillSource({ workspace: 'missing' }, suite.ctx)).rejects.toThrow(/workspace/i);
  });

  it('routes a { npm } source (surfacing the npm resolver version-pin error)', async () => {
    // An unpinned spec proves the dispatch reached resolveNpmSource, which is the
    // arm that enforces version pinning — no installed package needed.
    await expect(resolveSkillSource({ npm: 'unpinned-pkg' }, suite.ctx)).rejects.toThrow(
      /version-pinned/i,
    );
  });

  // What it was taken for is quoted: the path it resolved to, or the package it was to be.
  it.each([
    ['a path', { path: 'https://operator:hunter#2cret-x@host.invalid/r.git' }],
    ['a path, with digits before the #', { path: 'https://operator:12#2cret-x@host.invalid/r.git' }],
    ['a path with a query', { path: 'https://host.invalid/a.zip?sig=2cret-x' }],
    ['an npm package', { npm: 'https://operator:hunter#2cret-x@host.invalid/r.git' }],
  ])('a url given for %s is refused without its login or query', async (_what, source) => {
    const error = await rejectionOf(() => resolveSkillSource(source, suite.ctx));
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      expect(`${cause.message}\n${cause.stack ?? ''}`).not.toMatch(/hunter|2cret-x|operator/);
    }
  });

  // Its message has no setter, so hiding by assignment would throw in place of the failure.
  it('a failure caused by a DOMException is still that failure, without the url\'s login', async () => {
    const url = 'https://operator:2cret-x@host.invalid/a.zip';
    const failure = new Error('no answer', { cause: new DOMException(`gave up on ${url}`, 'TimeoutError') });
    vi.doMock('../../src/skill-source/sources/url-source.js', () => ({ resolveUrlSource: () => Promise.reject(failure) }));
    vi.resetModules();
    try {
      const fresh = await import('../../src/skill-source/resolve-skill-source.js');
      expect(await rejectionOf(() => fresh.resolveSkillSource({ url }, suite.ctx))).toBe(failure);
    } finally {
      vi.doUnmock('../../src/skill-source/sources/url-source.js');
      vi.resetModules();
    }
    expect(failure.cause).toMatchObject({ message: 'gave up on https://host.invalid/a.zip' });
  });

  it('a url given for an npm package is refused without its login where it is only located', () => {
    const source = { npm: 'https://operator:hunter#2cret-x@host.invalid/r.git' };
    expect(() => locateSkillSource(source, suite.root)).toThrow(expect.objectContaining({
      code: 'SKILL_SOURCE_SPEC_INVALID',
      message: expect.not.stringMatching(/hunter|2cret-x|operator/),
    }));
  });

  it('routes a { url } source via the lazily-imported url resolver', async () => {
    // A .zip url with no sha256 proves the dynamic import of resolveUrlSource ran:
    // that resolver is the only place the "requires a sha256" error originates.
    await expect(
      resolveSkillSource({ url: 'https://example.test/skill.zip' }, suite.ctx),
    ).rejects.toThrow(/sha256/i);
  });

  it('throws on an unknown descriptor shape (exhaustiveness guard)', async () => {
    await expect(
      // Cast through unknown: a runtime-invalid descriptor with no recognized arm.
      resolveSkillSource({ bogus: true } as unknown as Parameters<typeof resolveSkillSource>[0], suite.ctx),
    ).rejects.toThrow(/Unhandled skill source/i);
  });
});
