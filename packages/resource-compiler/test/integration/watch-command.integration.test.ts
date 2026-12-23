/**
 * What `watch` compiles, and says, when files change. Its events are the OS's own, so each test saves
 * until the watch has said what the test waits for: none waits for time to pass.
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, type DirectoriesWatch, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compileOnChange } from '../../src/cli/watch-command.js';

const scratch = tempDirTracker('watch-command-');
let base: string;
let input: string;
let output: string;
let said: string[];
let watch: DirectoriesWatch | undefined;

beforeEach(() => {
  base = scratch.create();
  input = safePath.join(base, 'in');
  output = safePath.join(base, 'out');
  mkdirSyncReal(input);
  said = [];
  const say = (...parts: unknown[]): void => {
    // The time of day is not the subject.
    said.push(parts.join(' ').replace(/^\[[^\]]*\]/u, '[time]').replaceAll(base, '<base>'));
  };
  vi.spyOn(console, 'log').mockImplementation(say);
  vi.spyOn(console, 'error').mockImplementation(say);
});
afterEach(() => {
  watch?.close();
  watch = undefined;
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

const write = (name: string, text: string): void => writeFileSync(safePath.join(input, name), text);
const compiled = (name: string): string => readFileSync(safePath.join(output, name), 'utf8');

async function start(pattern?: string): Promise<void> {
  watch = await compileOnChange({ inputDir: input, outputDir: output, ...(pattern === undefined ? {} : { pattern }) });
}

/** Do `change` until the watch has said `line`; what it said from the first change on. */
async function saidAfter(change: () => void, line: string): Promise<string[]> {
  const from = said.length;
  const saidIt = (): boolean => said.slice(from).includes(line);
  while (!saidIt() && watch !== undefined) {
    change();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return said.slice(from);
}

describe('compileOnChange', () => {
  it('compiles everything at the start, then only the file that changed', async () => {
    write('a.md', '# A one');
    write('b.md', '# B one');
    await start();
    expect(said).toEqual(['Initial compilation: 2 succeeded, 0 failed', '']);
    rmSync(safePath.join(output, 'b.js'));

    const lines = await saidAfter(() => write('a.md', '# A two'), '  Recompiled: 1 succeeded, 0 failed');

    expect(lines.slice(0, 2)).toEqual(['[time] File changed: a.md', '  Recompiled: 1 succeeded, 0 failed']);
    expect(compiled('a.js')).toContain('A two');
    expect(() => compiled('b.js')).toThrow('ENOENT');
  });

  it('compiles a file added in a new directory, and leaves alone what the pattern does not match', async () => {
    await start('**/*.md');
    const lines = await saidAfter(() => {
      mkdirSyncReal(safePath.join(input, 'new'), { recursive: true });
      write('notes.txt', 'not markdown');
      write('new/c.md', '# C');
    }, '[time] File added: new/c.md');
    expect(lines.filter((line) => line.includes('notes.txt'))).toEqual([]);
    await vi.waitUntil(() => said.includes('  Recompiled: 1 succeeded, 0 failed'));
    expect(compiled('new/c.js')).toContain('# C');
  });

  it('says a file is removed, and compiles nothing for it', async () => {
    write('a.md', '# A');
    write('b.md', '# B');
    await start();
    const lines = await saidAfter(() => rmSync(safePath.join(input, 'a.md'), { force: true }), '[time] File removed: a.md');
    expect(lines).toEqual(['[time] File removed: a.md']);
    expect(compiled('a.js')).toContain('# A');
  });

  it('tries a file that failed again beside the next change', async () => {
    write('bad.md', '---\nbroken: [unclosed\n---\n\n## Test');
    await start();
    expect(said[0]).toBe('Initial compilation: 0 succeeded, 1 failed');
    const lines = await saidAfter(() => write('good.md', '# Good'), '  Recompiled: 1 succeeded, 1 failed');
    expect(lines.find((line) => line.startsWith('[time]'))).toBe('[time] File added: good.md');
    expect(lines.some((line) => line.startsWith('  Error: <base>/in/bad.md: '))).toBe(true);
  });

  it('waits for an input directory that is not there yet', async () => {
    rmSync(input, { recursive: true });
    await start();
    expect(said).toEqual(['Initial compilation: 0 succeeded, 0 failed', '']);
    await saidAfter(() => {
      mkdirSyncReal(input, { recursive: true });
      write('late.md', '# Late');
    }, '[time] File added: late.md');
  });

  it('names a match that leads out of the input, whose changes it cannot see', async (ctx) => {
    const capability = symlinkCapability();
    if (capability === null) return ctx.skip('this process may not make a link');
    writeFileSync(safePath.join(base, 'shared.md'), '# Shared');
    write('inside.md', '# Inside');
    createSymlink(capability, safePath.join(base, 'shared.md'), safePath.join(input, 'out.md'), 'file');
    createSymlink(capability, safePath.join(input, 'inside.md'), safePath.join(input, 'in.md'), 'file');
    await start();
    expect(said).toEqual([
      'Note: out.md leads out of <base>/in: a change to it is seen only when something in <base>/in changes too',
      'Initial compilation: 3 succeeded, 0 failed',
      '',
    ]);
  });
});
