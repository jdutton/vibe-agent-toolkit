/**
 * What a built skill holds, name by name and byte by byte, when its `files:` patterns meet every
 * kind of entry a project has: a package reached through a link, a build git ignores, dot files,
 * upper-case names, a directory a pattern matches, links and a named pipe. A file lost here is lost
 * from the skill a user installs, so the expected bundle is written out in full.
 *
 * System tier: the named pipe is made by spawning `mkfifo`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable, resolveExecutable, setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { packageSkillInRun } from '../test-helpers.js';

const POSIX = process.platform !== 'win32';
/** The library ignores letter case in a pattern on these two, whatever the volume does. */
const PATTERN_IGNORES_CASE = process.platform === 'darwin' || process.platform === 'win32';
const links = symlinkCapability();

const SKILL_TEXT = '---\nname: demo\ndescription: A skill whose files patterns meet every kind of entry.\n---\n\n# Demo\n\nUses its packs.\n';
/** Not UTF-8, so a copy that decoded it would change it. */
const BINARY = Buffer.from([0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x41]);

const PROJECT: Readonly<Record<string, string | Buffer>> = {
  'vibe-agent-toolkit.config.yaml': '{}\n',
  '.gitignore': 'packages/one/dist/\n',
  'skills/demo/SKILL.md': SKILL_TEXT,
  'packages/one/dist/a.json': '{"one":"a"}\n',
  'packages/one/dist/deep/.hidden.json': '{"one":"hidden"}\n',
  'packages/one/src/a.ts': 'export {};\n',
  'elsewhere/two/dist/z.json': '{"two":"z"}\r\n',
  'elsewhere/target.txt': 'reached through a link\n',
  'assets/UPPER.TXT': 'upper\n',
  'assets/lower.txt': 'lower\n',
  'assets/.dot.txt': 'dot\n',
  'assets/folder.txt/inside.md': 'not named by the pattern\n',
  'data/CASE/File.BIN': BINARY,
  'data/.config/x.yml': 'x: 1\n',
  'data/node_modules/dep/i.js': '"dep"\n',
  'data/[id].json': '{"id":1}\n',
  'data/README.md': '# Never packaged by a pattern\n',
};

const FILES = [
  { source: 'packages/*/dist/**', dest: 'packs' },
  { source: 'assets/*.txt', dest: 'assets', integrity: true },
  { source: 'data/**/*', dest: 'data', integrity: true },
];

/** Every entry under `dir`, by its path: a file's bytes in hex, anything else but a directory by its kind. */
function bundleAt(dir: string): Record<string, string> {
  const held: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = safePath.join(entry.parentPath, entry.name);
    const name = toForwardSlash(safePath.relative(dir, path));
    if (entry.isSymbolicLink()) held[name] = 'a link';
    else if (entry.isFile()) held[name] = readFileSync(path).toString('hex');
    else if (!entry.isDirectory()) held[name] = 'a special file';
  }
  return held;
}

const hex = (content: string | Buffer): string => Buffer.from(content).toString('hex');

describe('files: patterns - what the built skill holds', () => {
  const suite = setupAsyncTempDirSuite('files-built-bytes');
  let root = '';

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(async () => {
    await suite.beforeEach();
    root = safePath.join(suite.getTempDir(), 'project');
    for (const [relative, content] of Object.entries(PROJECT)) {
      const path = safePath.join(root, relative);
      mkdirSyncReal(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    if (links !== null) {
      createSymlink(links, safePath.join(root, 'elsewhere/two'), safePath.join(root, 'packages/two'), 'dir');
      createSymlink(links, safePath.join(root, 'elsewhere/target.txt'), safePath.join(root, 'assets/link.txt'), 'file');
      createSymlink(links, safePath.join(root, 'elsewhere'), safePath.join(root, 'assets/linkdir.txt'), 'dir');
      createSymlink(links, safePath.join(root, 'nowhere.txt'), safePath.join(root, 'assets/dangling.txt'), 'file');
      createSymlink(links, safePath.join(root, 'elsewhere'), safePath.join(root, 'data/linked'), 'dir');
    }
    if (POSIX) execFileSync(resolveExecutable('mkfifo'), [safePath.join(root, 'assets/pipe.txt')]);
    execFileSync(gitExecutable(), ['init', '-q', root]);
  });
  afterEach(suite.afterEach);

  it('holds exactly these files, with these bytes, and names what it left out', async () => {
    const outputPath = safePath.join(root, 'out', 'demo');

    const result = await packageSkillInRun(safePath.join(root, 'skills/demo/SKILL.md'), { outputPath, formats: ['directory'], files: FILES });

    expect(bundleAt(outputPath)).toEqual({
      'SKILL.md': hex(SKILL_TEXT),
      'packs/one/dist/a.json': hex('{"one":"a"}\n'),
      'packs/one/dist/deep/.hidden.json': hex('{"one":"hidden"}\n'),
      ...(links !== null && { 'packs/two/dist/z.json': hex('{"two":"z"}\r\n'), 'assets/link.txt': hex('reached through a link\n') }),
      ...(PATTERN_IGNORES_CASE && { 'assets/UPPER.TXT': hex('upper\n') }),
      'assets/lower.txt': hex('lower\n'),
      'assets/.dot.txt': hex('dot\n'),
      'data/CASE/File.BIN': hex(BINARY),
      'data/.config/x.yml': hex('x: 1\n'),
      'data/node_modules/dep/i.js': hex('"dep"\n'),
      'data/[id].json': hex('{"id":1}\n'),
    });
    expect((result.postBuildIssues ?? []).map(({ code, location }) => `${code} ${String(location)}`)).toEqual([
      'FILES_GLOB_DROPPED_NEVER_PACKAGED data/README.md',
      ...(links === null ? [] : ['FILES_GLOB_SKIPPED_NON_REGULAR_FILE assets/dangling.txt', 'FILES_GLOB_SKIPPED_NON_REGULAR_FILE assets/linkdir.txt']),
      ...(POSIX ? ['FILES_GLOB_SKIPPED_NON_REGULAR_FILE assets/pipe.txt'] : []),
      ...(links === null ? [] : ['FILES_GLOB_SKIPPED_NON_REGULAR_FILE data/linked']),
    ]);
  });

  it.skipIf(links === null)('is not built from a file git ignores that a pattern reaches through a link', async () => {
    writeFileSync(safePath.join(root, '.gitignore'), 'dist/\n');
    const outputPath = safePath.join(root, 'out', 'demo');

    await expect(packageSkillInRun(safePath.join(root, 'skills/demo/SKILL.md'), { outputPath, formats: ['directory'], files: FILES })).rejects.toMatchObject({
      result: { postBuildIssues: expect.arrayContaining([expect.objectContaining({ code: 'LINK_TO_GITIGNORED_FILE', location: 'packages/two/dist/z.json' })]) },
    });
    expect(existsSync(outputPath)).toBe(false);
  });
});
