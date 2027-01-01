/**
 * The marketplace build's copies, classified by the tree each step touches: a source
 * the OS will not read is the build's INPUT (a `source` fault, `INPUT_UNREADABLE`), a
 * write it refuses — a full disk — is the run stopping (`RUN_INCOMPLETE`). Neither is
 * `INTERNAL_ERROR`. Refusals are injected (`installFaultFs` for the read proof's
 * non-blocking open, `refuseSyncFs` / `refuseAsyncFs` for the writes), so every
 * platform and root reaches both sides.
 */

import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, createSymlink, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs, refuseAsyncFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { composePublishTree } from '../../src/commands/claude/marketplace/publish-tree.js';
import { readAuthorPluginJson } from '../../src/commands/claude/plugin/plugin-validators.js';
import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { copyFileIntoMarketplace, copyTreeIntoMarketplace } from '../../src/utils/marketplace-io.js';
import { configNamedFileAbsent } from '../../src/utils/project-root-policy.js';
import { readShippedInput } from '../../src/utils/shipped-input.js';
import { writeFileTree } from '../system/test-common.js';
import { commitTestFixture } from '../test-helpers.js';

/** Fail the read proof's open of exactly `path` with `EACCES`; the returned restore lifts it. */
function refuseOpen(root: string, path: string): () => void {
  const session = installFaultFs({ within: root, faults: [{ family: 'read', op: 'open', path: (p) => p === path, errno: 'EACCES' }] });
  return () => session.restore();
}

/** The refusal `work` ends with, as the command would publish it. */
async function refusalOf(work: () => Promise<void>): Promise<{ code: string; message: string; side: unknown }> {
  try {
    await work();
  } catch (error) {
    return { code: refusalCodeOf(error), message: (error as Error).message, side: (error as { side?: unknown }).side };
  }
  throw new Error('expected the copy to be refused');
}

describe('marketplace copies', () => {
  let root: string;
  let restore: (() => void) | undefined;

  beforeEach(() => {
    root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-mp-io-'));
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('codes an unreadable source file as the build\'s input, naming it, and writes nothing', async () => {
    const source = safePath.join(root, 'LICENSE');
    writeFileSync(source, 'MIT\n');
    const target = safePath.join(root, 'out', 'LICENSE');
    restore = refuseOpen(root, source);

    const refusal = await refusalOf(() => copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root, relative: 'out/LICENSE' }, 'LICENSE', 'dist/LICENSE'));

    expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', side: 'source', message: expect.stringContaining('Could not read LICENSE (EACCES)') as unknown });
    expect(existsSync(target)).toBe(false);
  });

  it('codes a write the OS refuses (a full disk) as the run stopping', async () => {
    const source = safePath.join(root, 'LICENSE');
    writeFileSync(source, 'MIT\n');
    const target = safePath.join(root, 'out', 'LICENSE');
    const session = installFaultFs({ within: root, faults: [{ family: 'write', path: (p) => p === target, errno: 'ENOSPC' }] });
    restore = () => session.restore();

    const refusal = await refusalOf(() => copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root, relative: 'out/LICENSE' }, 'LICENSE', 'dist/LICENSE'));

    expect(refusal).toMatchObject({ code: 'RUN_INCOMPLETE', side: 'destination', message: expect.stringContaining('dist/LICENSE') as unknown });
  });

  // The marketplace tree holds what earlier phases copied in, links kept. A file copied into it is
  // never written through one: the build's input put the link there, so it is the input's layout.
  it.for([
    { relative: 'plugin/linked.md', link: 'plugin/linked.md', type: 'file' },
    { relative: 'plugin/linkdir/deep/x.md', link: 'plugin/linkdir', type: 'dir' },
  ] as const)('never copies a file through a link the tree holds ($relative): refused as the input\'s, naming it, nothing written where it points', async ({ relative, link, type }, { skip }) => {
    const cap = symlinkCapability() ?? skip();
    const source = safePath.join(root, 'payload.md');
    writeFileSync(source, 'payload');
    mkdirSyncReal(safePath.join(root, 'outside'));
    writeFileSync(safePath.join(root, 'outside', 'victim.md'), 'precious');
    mkdirSyncReal(safePath.join(root, 'out', 'plugin'), { recursive: true });
    const pointedAt = type === 'file' ? safePath.join(root, 'outside', 'victim.md') : safePath.join(root, 'outside');
    createSymlink(cap, pointedAt, safePath.join(root, 'out', link), type);

    const refusal = await refusalOf(() => copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root: safePath.join(root, 'out'), relative }, 'payload.md', `plugin files[].dest ${relative}`));

    expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', side: 'source' });
    expect(refusal.message).toContain(`plugin files[].dest ${relative}`);
    expect(refusal.message).toContain(safePath.join(root, 'out', link));
    expect(readFileSync(safePath.join(root, 'outside', 'victim.md'), 'utf8')).toBe('precious');
    expect(readdirSync(safePath.join(root, 'outside'))).toEqual(['victim.md']);
  });

  it('a later copy replaces an earlier one\'s regular file, and never a directory', async () => {
    const source = safePath.join(root, 'payload.md');
    writeFileSync(source, 'later');
    mkdirSyncReal(safePath.join(root, 'out', 'a-directory'), { recursive: true });
    writeFileSync(safePath.join(root, 'out', 'README.md'), 'earlier');

    await copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root: safePath.join(root, 'out'), relative: 'README.md' }, 'payload.md', 'README.md');
    expect(readFileSync(safePath.join(root, 'out', 'README.md'), 'utf8')).toBe('later');

    const refusal = await refusalOf(() => copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root: safePath.join(root, 'out'), relative: 'a-directory' }, 'payload.md', 'a-directory'));
    expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', side: 'source' });
    expect(readdirSync(safePath.join(root, 'out', 'a-directory'))).toEqual([]);
  });

  // A pool skill goes UNDER the staged plugin, which holds what earlier copies kept. The link an
  // earlier one left — at the copy's own name, or above it — is the input's layout, never followed.
  it.for([
    { link: 'skills/group/pool-a', label: 'where the copy goes' },
    { link: 'skills/group', label: 'one directory above it' },
    { link: 'skills', label: 'two directories above it' },
  ])('never copies a tree through a link standing $label ($link): refused as the input\'s, naming it, the directory it points at untouched', async ({ link }, { skip }) => {
    const cap = symlinkCapability() ?? skip();
    const tree = safePath.join(root, 'dist', 'skills', 'pool-a');
    mkdirSyncReal(tree, { recursive: true });
    writeFileSync(safePath.join(tree, 'SKILL.md'), '# a\n');
    mkdirSyncReal(safePath.join(root, 'outside'));
    const standing = safePath.join(root, 'out', link);
    mkdirSyncReal(safePath.join(standing, '..'), { recursive: true });
    createSymlink(cap, safePath.join(root, 'outside'), standing, 'dir');

    const refusal = await refusalOf(() => copyTreeIntoMarketplace({ path: tree, side: 'source' }, { root: safePath.join(root, 'out'), relative: 'skills/group/pool-a' }, 'dist/skills/pool-a', 'skills/group/pool-a'));

    expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', side: 'source' });
    expect(refusal.message).toContain(standing);
    expect(refusal.message).toContain('dist/skills/pool-a');
    expect(readdirSync(safePath.join(root, 'outside'))).toEqual([]);
  });

  it('codes an unreadable file inside a tree as the build\'s input, naming the file under the label', async () => {
    const tree = safePath.join(root, 'dist', 'skills', 'pool-a');
    mkdirSyncReal(safePath.join(tree, 'resources'), { recursive: true });
    writeFileSync(safePath.join(tree, 'SKILL.md'), '# a\n');
    writeFileSync(safePath.join(tree, 'resources', 'r.md'), '# r\n');
    restore = refuseOpen(root, safePath.join(tree, 'resources', 'r.md'));

    const refusal = await refusalOf(() => copyTreeIntoMarketplace({ path: tree, side: 'source' }, { root: safePath.join(root, 'out'), relative: '' }, 'dist/skills/pool-a', 'out'));

    expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', side: 'source', message: expect.stringContaining(safePath.join(tree, 'resources', 'r.md')) as unknown });
  });

  it('classifies a write the OS refuses by the path it names: the marketplace tree, the run stopping', async () => {
    const source = safePath.join(root, 'LICENSE');
    writeFileSync(source, 'MIT\n');
    restore = refuseAsyncFs('mkdir', safePath.join(root, 'out'), 'EACCES');

    const refusal = await refusalOf(() => copyFileIntoMarketplace({ path: source, projectRoot: root, namedBy: 'config' }, { root, relative: 'out/LICENSE' }, 'LICENSE', 'dist/LICENSE'));

    expect(refusal).toMatchObject({ code: 'RUN_INCOMPLETE', side: 'destination' });
  });

  it('codes a tree copy the OS refuses to write as the run stopping', async () => {
    const tree = safePath.join(root, 'tree');
    mkdirSyncReal(tree);
    writeFileSync(safePath.join(tree, 'SKILL.md'), '# a\n');
    restore = refuseAsyncFs('mkdir', safePath.join(root, 'out'), 'ENOSPC');

    const refusal = await refusalOf(() => copyTreeIntoMarketplace({ path: tree, side: 'source' }, { root: safePath.join(root, 'out'), relative: '' }, 'tree', 'out'));

    expect(refusal).toMatchObject({ code: 'RUN_INCOMPLETE', side: 'destination' });
  });

  // Under `vat build` the run's own skills phase wrote dist/skills: a file there the OS will not
  // read is the run's output, not an input — the side the caller declares, never assumed `source`.
  it('codes an unreadable file in a tree the run itself wrote on the side the caller declares', async () => {
    const tree = safePath.join(root, 'dist', 'skills', 'pool-b');
    mkdirSyncReal(tree, { recursive: true });
    writeFileSync(safePath.join(tree, 'SKILL.md'), '# b\n');
    restore = refuseOpen(root, safePath.join(tree, 'SKILL.md'));

    const refusal = await refusalOf(() => copyTreeIntoMarketplace({ path: tree, side: 'destination' }, { root: safePath.join(root, 'out'), relative: '' }, 'dist/skills/pool-b', 'out'));

    expect(refusal).toMatchObject({ code: 'RUN_INCOMPLETE', side: 'destination' });
  });
});

/** Each judges what it is given, whoever asked about it before. */
describe('a link to an ignored file, at each place that reads one', () => {
  it.for([
    ['copyFileIntoMarketplace', (root: string) => copyFileIntoMarketplace({ path: safePath.join(root, 'link.json'), projectRoot: root, namedBy: 'config' }, { root: safePath.join(root, 'out'), relative: 'a.json' }, 'link.json', 'a.json')],
    ['readShippedInput', (root: string) => readShippedInput({ path: safePath.join(root, 'link.json'), projectRoot: root, namedBy: 'config' }, configNamedFileAbsent('publish.readme', 'link.json'))],
    ['readAuthorPluginJson', (root: string) => readAuthorPluginJson(root, root)],
  ] as const)('%s refuses it, and nothing is written', async ([, read], { skip }) => {
    const cap = symlinkCapability() ?? skip();
    const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-judged-again-'));
    try {
      writeFileTree(root, { '.gitignore': 'hidden.json\n', 'hidden.json': '{"name":"made-up-secret"}', '.claude-plugin/README.md': 'x\n' });
      createSymlink(cap, 'hidden.json', safePath.join(root, 'link.json'), 'file');
      createSymlink(cap, '../hidden.json', safePath.join(root, '.claude-plugin/plugin.json'), 'file');
      commitTestFixture(root);

      const refusal = await refusalOf(async () => { await read(root); });

      expect(refusal).toMatchObject({ code: 'INPUT_UNREADABLE', message: expect.stringContaining('leads to hidden.json, a file git ignores') as unknown });
      expect(existsSync(safePath.join(root, 'out'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** What a publish takes by the names its config gives. */
describe.skipIf(symlinkCapability() === null)('publishing by a link to a tracked file', () => {
  it('publishes the text the link leads to, as a file', async () => {
    const base = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-publish-links-'));
    try {
      const configDir = safePath.join(base, 'project');
      const outputDir = safePath.join(base, 'published');
      mkdirSyncReal(outputDir);
      writeFileTree(configDir, { 'dist/.claude/plugins/marketplaces/m/.claude-plugin/marketplace.json': '{"name":"m"}', '.gitignore': 'dist/\n', 'texts/r.md': 'readme\n', 'texts/c.md': '## [Unreleased]\n- change\n', 'texts/l.txt': 'license\n' });
      const cap = symlinkCapability();
      if (cap !== null) for (const name of ['r.md', 'c.md', 'l.txt']) createSymlink(cap, `texts/${name}`, safePath.join(configDir, name), 'file');
      commitTestFixture(configDir);
      await composePublishTree({ marketplaceName: 'm', configDir, outputDir, readme: { sourcePath: 'r.md' }, changelog: { sourcePath: 'c.md' }, license: { type: 'file', filePath: 'l.txt' } });
      expect(['README.md', 'CHANGELOG.md', 'LICENSE'].map((name) => [lstatSync(safePath.join(outputDir, name)).isFile(), readFileSync(safePath.join(outputDir, name), 'utf8')]))
        .toEqual([[true, 'readme\n'], [true, '## [Unreleased]\n- change\n'], [true, 'license\n']]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
