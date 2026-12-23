/**
 * Which files each command takes where the `glob` library has a rule of its own: an input directory that is
 * itself a link, which it does not take `**` into, and a pattern far from the input, which it answers absolutely.
 */
import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateTypes } from '../../src/cli/generate-types-command.js';
import { compileOnChange } from '../../src/cli/watch-command.js';
import { compileMarkdownResources } from '../../src/compiler/markdown-compiler.js';

const capability = symlinkCapability();
const scratch = tempDirTracker('linked-input-');
let base: string;
const at = (...names: string[]): string => safePath.join(base, ...names);

beforeEach(() => {
  base = scratch.create();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

/** What each command took, by the paths it reports or writes. */
const COMMANDS: Record<string, (inputDir: string, pattern: string) => Promise<string[]>> = {
  compile: async (inputDir, pattern) => (await compileMarkdownResources({ inputDir, outputDir: at('out'), pattern })).map(({ sourcePath }) => sourcePath),
  'generate-types': async (inputDir, pattern) => (await generateTypes(inputDir, pattern, false)).map(({ sourcePath }) => sourcePath),
  watch: async (inputDir, pattern) => {
    const processed = vi.mocked(console.log).mock.calls;
    const looked = new Error('one look is enough');
    await expect(compileOnChange({ inputDir, outputDir: at('out'), pattern, verbose: true }, () => Promise.reject(looked))).rejects.toBe(looked);
    return processed.flatMap(([line]) => /^ {2}Processing (.*)\.\.\.$/.exec(String(line))?.[1] ?? []).map((file) => safePath.resolve(inputDir, file));
  },
};

describe.skipIf(capability === null).each(Object.keys(COMMANDS))('%s, an input directory that is a link', (command) => {
  it.each<[string, string, string, string[]]>([
    ['a link', 'link', '**/*.md', ['link/a.md', 'link/sub/b.md']],
    ['a link through another link', 'again/linked', '**/*.md', ['again/linked/a.md', 'again/linked/sub/b.md']],
    // Beside the link, as it always was: not beside the directory it leads to.
    ['a link, the pattern climbing out', 'link', '../*.md', ['top.md']],
  ])('%s: takes its files, named as typed, and enters no link inside', async (_what, input, pattern, expected) => {
    if (capability === null) throw new Error('skipped without links');
    plantFiles(base, { 'top.md': '# T', 'real/docs/a.md': '# A', 'real/docs/sub/b.md': '# B', 'real/beside.md': '# C', 'other/c.md': '# D' });
    createSymlink(capability, at('real', 'docs'), at('link'), 'dir');
    createSymlink(capability, at('real'), at('again'), 'dir');
    createSymlink(capability, at('other'), at('real', 'docs', 'inner'), 'dir');
    createSymlink(capability, at('real', 'docs'), at('real', 'linked'), 'dir');
    expect(await COMMANDS[command]?.(at(input), pattern)).toEqual(expected.map((path) => at(path)));
  });
});

it.each(Object.keys(COMMANDS))('%s takes the files of an absolute pattern far from its input', async (command) => {
  plantFiles(base, { 'a.md': '# A' });
  const far = process.platform === 'win32' ? 'C:/Windows' : '/usr';
  expect(await COMMANDS[command]?.(far, at('*.md'))).toEqual([at('a.md')]);
});
