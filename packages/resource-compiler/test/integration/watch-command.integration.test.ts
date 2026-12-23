/**
 * What `watch` compiles, and says, when files change. The events are the system's own. Each test lets
 * the look that follows a new watch go by before it changes anything, so only an event can bring the
 * next, and then saves until the watch has said what the test waits for: none waits for time to pass.
 */

import { spawn } from 'node:child_process';
import nodeFs, { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { fsFaultOf, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, type DirectoriesWatch, mkdirSyncReal, symlinkCapability, type watchDirectories } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, NODE_EXECUTABLE, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compileOnChange } from '../../src/cli/watch-command.js';

/** How many looks the watch has taken, each counted once it is over. */
const looks = vi.hoisted(() => ({ count: 0 }));
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const io = await importOriginal<{ watchDirectories: typeof watchDirectories }>();
  return {
    ...io,
    watchDirectories: (root: string, options: Parameters<typeof io.watchDirectories>[1]) =>
      io.watchDirectories(root, {
        ...options,
        onChange: async () => {
          await options.onChange();
          looks.count += 1;
        },
      }),
  };
});

/** For what another process or the system does, on a loaded machine. */
const PATIENCE = { timeout: 20_000, interval: 10 };

const scratch = tempDirTracker('watch-command-');
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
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
  looks.count = 0;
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
  Object.defineProperty(process, 'platform', platform);
  scratch.cleanupAll();
});

const write = (name: string, text: string): void => {
  const path = safePath.join(input, name);
  mkdirSyncReal(safePath.join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const compiled = (name: string): string => readFileSync(safePath.join(output, name), 'utf8');

/** Start the watch, up to the end of the look that follows its new watches. */
async function start(pattern?: string): Promise<void> {
  watch = await compileOnChange({ inputDir: input, outputDir: output, ...(pattern === undefined ? {} : { pattern }) });
  await vi.waitUntil(() => looks.count === 2, PATIENCE);
}

/** Do `change` until the watch has said `line`; what it said from the first change on. */
async function saidAfter(change: () => void, line: string): Promise<string[]> {
  const from = said.length;
  const mine = watch;
  while (!said.slice(from).includes(line) && watch === mine) {
    try {
      change();
    } catch (error) {
      // On Windows a deleted name lingers while a handle on it is open, and refuses.
      if (process.platform !== 'win32' || fsFaultOf(error) === undefined) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return said.slice(from);
}

/** Wait for one more look, brought by a file of the pattern's that compiles. */
async function anotherLook(name: string): Promise<string[]> {
  return await saidAfter(() => write(name, `# ${name}`), '  Recompiled: 1 succeeded, 0 failed');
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

  it('compiles a file added in a directory that was there from the start', async () => {
    write('docs/deep/a.md', '# A');
    await start('docs/**/*.md');
    await saidAfter(() => write('docs/deep/b.md', '# B'), '[time] File added: docs/deep/b.md');
    await vi.waitUntil(() => said.includes('  Recompiled: 1 succeeded, 0 failed'), PATIENCE);
    expect(compiled('docs/deep/b.js')).toContain('# B');
  });

  it('compiles a file added in a new directory, and leaves alone what the pattern does not match', async () => {
    await start('**/*.md');
    const lines = await saidAfter(() => {
      write('notes.txt', 'not markdown');
      write('new/c.md', '# C');
    }, '[time] File added: new/c.md');
    expect(lines.filter((line) => line.includes('notes.txt'))).toEqual([]);
    await vi.waitUntil(() => said.includes('  Recompiled: 1 succeeded, 0 failed'), PATIENCE);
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
    await saidAfter(() => write('late.md', '# Late'), '[time] File added: late.md');
  });
});

describe('compileOnChange, what it cannot see', () => {
  const unseen = (file: string): string => `Note: ${file} leads to a file that is not watched: a change to it is seen only when something watched changes too`;

  it('names a match that leads out of the input or of the pattern, at the start and when it is added', async (ctx) => {
    const capability = symlinkCapability();
    if (capability === null) return ctx.skip('this process may not make a link');
    writeFileSync(safePath.join(base, 'shared.md'), '# Shared');
    write('docs/inside.md', '# Inside');
    write('other/target.md', '# Target');
    const link = (target: string, name: string): void => createSymlink(capability, target, safePath.join(input, 'docs', name), 'file');
    link(safePath.join(base, 'shared.md'), 'out.md');
    link(safePath.join(input, 'other', 'target.md'), 'beside.md');
    link(safePath.join(input, 'docs', 'inside.md'), 'within.md');
    await start('docs/*.md');
    expect(said).toEqual([unseen('docs/beside.md'), unseen('docs/out.md'), 'Initial compilation: 4 succeeded, 0 failed', '']);

    const lines = await saidAfter(() => {
      if (!existsSync(safePath.join(input, 'docs', 'late.md'))) link(safePath.join(base, 'shared.md'), 'late.md');
    }, unseen('docs/late.md'));
    expect(lines[0]).toBe('[time] File added: docs/late.md');
  });

  it('names what the pattern itself finds outside the input', async () => {
    writeFileSync(safePath.join(base, 'beside.md'), '# Beside');
    await start('../*.md');
    expect(said[0]).toBe(unseen('../beside.md'));
  });

  it.skipIf(CANNOT_DENY_READS)('names a directory it cannot read once, compiles the rest, and does not call its files removed', async () => {
    // A directory at a time, as on Linux, the watch meets the refusal too.
    Object.defineProperty(process, 'platform', { value: 'linux' });
    write('closed/a.md', '# A');
    write('b.md', '# B');
    const closed = safePath.join(input, 'closed');
    await start();
    try {
      chmodSync(closed, 0o000);
      const refusal = 'Watcher error: <base>/in/closed is left out until it can be read: ';
      const lines = await anotherLook('c.md');
      const later = await anotherLook('d.md');
      const all = [...lines, ...later];
      expect(all.filter((line) => line.startsWith('Watcher error: '))).toEqual([expect.stringMatching(new RegExp(`^${refusal}EACCES`))]);
      expect(all.filter((line) => line.includes('removed'))).toEqual([]);
    } finally {
      chmodSync(closed, 0o755);
    }
  });

  it.skipIf(CANNOT_DENY_READS)('says once that the input itself cannot be read, and compiles it when it can', async () => {
    write('a.md', '# A');
    chmodSync(input, 0o000);
    try {
      watch = await compileOnChange({ inputDir: input, outputDir: output });
      await vi.waitUntil(() => looks.count === 2, PATIENCE);
      expect(said).toEqual([expect.stringMatching(/^Watcher error: <base>\/in is left out until it can be read: EACCES/), 'Initial compilation: 0 succeeded, 0 failed', '']);
    } finally {
      chmodSync(input, 0o755);
    }
    await saidAfter(() => {
      chmodSync(input, 0o700);
      chmodSync(input, 0o755);
    }, '[time] File added: a.md');
  });

  it('says that a directory the system will not watch is not seen', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    write('full/a.md', '# A');
    const real = nodeFs.watch.bind(nodeFs) as (...args: unknown[]) => nodeFs.FSWatcher;
    const refusing = (path: string, ...rest: unknown[]): nodeFs.FSWatcher => {
      if (path.endsWith('/full')) throw Object.assign(new Error('ENOSPC: refused, watch'), { code: 'ENOSPC', errno: -28, syscall: 'watch' });
      return real(path, ...rest);
    };
    vi.spyOn(nodeFs, 'watch').mockImplementation(refusing as typeof nodeFs.watch);
    await start();
    expect(said).toEqual(['Watcher error: changes in <base>/in/full are not seen: ENOSPC: refused, watch', 'Initial compilation: 1 succeeded, 0 failed', '']);
  });
});

describe('vat-compile-resources watch', () => {
  it('compiles, sees a change, and ends on a signal', async () => {
    write('a.md', '# A');
    const bin = safePath.join(import.meta.dirname, '../../bin/vat-compile-resources');
    const child = spawn(NODE_EXECUTABLE, [bin, 'watch', input, output], { stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = new Promise<unknown[]>((resolve) => child.once('exit', (...how) => resolve(how)));
    const lines: string[] = [];
    createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
    const has = (text: string): boolean => lines.some((line) => line.includes(text));
    try {
      await vi.waitUntil(() => has('Initial compilation: 1 succeeded, 0 failed'), PATIENCE);
      await vi.waitUntil(() => {
        write('b.md', '# B');
        return has('File added: b.md');
      }, PATIENCE);
      child.kill('SIGTERM');
      expect(await ended).toEqual([null, 'SIGTERM']);
      // Windows ends a process from outside without a word to it.
      expect(has('Stopping file watcher...')).toBe(process.platform !== 'win32');
    } finally {
      child.kill('SIGKILL');
    }
  });
});
