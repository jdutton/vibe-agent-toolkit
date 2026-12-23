/**
 * What `watch` compiles, and says, when files change. `watchDirectories` has its own tests: here a stand-in
 * hands over what it is given, and the test takes each look itself, so none waits for one. The real one
 * is used where its events, its watches or the process are the subject.
 */

import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, type DirectoriesWatch, mkdirSyncReal, symlinkCapability, type watchDirectories } from '@vibe-agent-toolkit/utils/io';
import { atLeastTierTimeout, CANNOT_DENY_READS, countersMoved, NODE_EXECUTABLE, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { compileOnChange, registerWatchCommand } from '../../src/cli/watch-command.js';

type Options = Parameters<typeof watchDirectories>[1];
type Watch = (root: string, options: Options) => Promise<DirectoriesWatch>;

/** What stands for `watchDirectories`, and the real one. */
const watching = vi.hoisted(() => ({ watch: undefined as unknown as Watch, real: undefined as unknown as Watch }));
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const io = await importOriginal<{ watchDirectories: Watch }>();
  watching.real = io.watchDirectories;
  return { ...io, watchDirectories: ((...given) => watching.watch(...given)) satisfies Watch };
});

/** For what another process or the system does, on a loaded machine. */
const PATIENCE = { timeout: atLeastTierTimeout(inject('tierTestTimeout'), 20_000), interval: 10 };

const scratch = tempDirTracker('watch-command-');
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let base: string;
let input: string;
let output: string;
let said: string[];
let watch: DirectoriesWatch | undefined;
/** What the watch was asked for. */
let asked: Options;

beforeEach(() => {
  base = scratch.create();
  input = safePath.join(base, 'in');
  output = safePath.join(base, 'out');
  mkdirSyncReal(input);
  said = [];
  asked = undefined as unknown as Options;
  watching.watch = async (_root, options) => {
    asked = options;
    await options.onChange();
    return { close: () => undefined, ended: Promise.resolve() };
  };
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

/** Start the watch, its first look taken. */
async function start(pattern?: string): Promise<void> {
  watch = await compileOnChange({ inputDir: input, outputDir: output, ...(pattern === undefined ? {} : { pattern }) });
}

/** Do `change`, and take one look: what it said. */
async function saidAfter(change: () => void): Promise<string[]> {
  const from = said.length;
  change();
  await asked.onChange();
  return said.slice(from);
}

const RECOMPILED = '  Recompiled: 1 succeeded, 0 failed';

describe('compileOnChange', () => {
  it('compiles everything at the start, then only the file that changed', async () => {
    write('a.md', '# A one');
    write('b.md', '# B one');
    await start();
    expect(said).toEqual(['Initial compilation: 2 succeeded, 0 failed', '']);
    rmSync(safePath.join(output, 'b.js'));

    const lines = await saidAfter(() => write('a.md', '# A, the second'));

    expect(lines).toEqual(['[time] File changed: a.md', RECOMPILED]);
    expect(compiled('a.js')).toContain('A, the second');
    expect(() => compiled('b.js')).toThrow('ENOENT');
  });

  it('compiles a file added in a new directory, and leaves alone what the pattern does not match', async () => {
    await start('docs/**/*.md');
    const lines = await saidAfter(() => {
      write('docs/notes.txt', 'not markdown');
      write('other.md', '# Other');
      write('docs/new/c.md', '# C');
    });
    expect(lines).toEqual(['[time] File added: docs/new/c.md', RECOMPILED]);
    expect(compiled('docs/new/c.js')).toContain('# C');
  });

  it('says nothing, and compiles nothing, when nothing of the pattern\'s changed', async () => {
    write('a.md', '# A');
    await start();
    expect(await saidAfter(() => write('notes.txt', 'not markdown'))).toEqual([]);
  });

  it('says a file is removed, and compiles nothing for it', async () => {
    write('a.md', '# A');
    write('b.md', '# B');
    await start();
    const lines = await saidAfter(() => rmSync(safePath.join(input, 'a.md')));
    expect(lines).toEqual(['[time] File removed: a.md']);
    expect(compiled('a.js')).toContain('# A');
  });

  it('tries a file that failed again beside the next change', async () => {
    write('bad.md', '---\nbroken: [unclosed\n---\n\n## Test');
    await start();
    expect(said[0]).toBe('Initial compilation: 0 succeeded, 1 failed');
    const lines = await saidAfter(() => write('good.md', '# Good'));
    expect(lines).toEqual(['[time] File added: good.md', '  Recompiled: 1 succeeded, 1 failed', expect.stringMatching(/^ {2}Error: <base>\/in\/bad.md: /)]);
  });

  it('says that the input directory is not there, each time it goes', async () => {
    rmSync(input, { recursive: true });
    const gone = 'Note: <base>/in is not there: waiting for it';
    await start();
    expect(said).toEqual([gone, 'Initial compilation: 0 succeeded, 0 failed', '']);
    expect(await saidAfter(() => undefined)).toEqual([]);
    expect(await saidAfter(() => write('late.md', '# Late'))).toEqual(['[time] File added: late.md', RECOMPILED]);
    expect(await saidAfter(() => rmSync(input, { recursive: true }))).toEqual([gone, '[time] File removed: late.md']);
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

    expect(await saidAfter(() => link(safePath.join(base, 'shared.md'), 'late.md'))).toEqual(['[time] File added: docs/late.md', unseen('docs/late.md'), RECOMPILED]);
  });

  it('names what the pattern itself finds outside the input', async () => {
    writeFileSync(safePath.join(base, 'beside.md'), '# Beside');
    await start('../*.md');
    expect(said[0]).toBe(unseen('../beside.md'));
  });

  it.skipIf(CANNOT_DENY_READS)('names a directory it cannot read once, compiles the rest, and does not call its files removed', async () => {
    write('closed/a.md', '# A');
    write('b.md', '# B');
    const closed = safePath.join(input, 'closed');
    await start();
    try {
      chmodSync(closed, 0o000);
      const lines = await saidAfter(() => {
        write('c.md', '# C');
        // A directory at a time, as on Linux, the watch meets the refusal too.
        asked.onUnwatched(closed, watchError('EACCES', -13));
      });
      expect(lines).toEqual([expect.stringMatching(/^Watcher error: <base>\/in\/closed is left out until it can be read: EACCES/), '[time] File added: c.md', RECOMPILED]);
      expect(await saidAfter(() => write('d.md', '# D'))).toEqual(['[time] File added: d.md', RECOMPILED]);
    } finally {
      chmodSync(closed, 0o755);
    }
    expect(await saidAfter(() => undefined)).toEqual([]);
    try {
      chmodSync(closed, 0o000);
      expect(await saidAfter(() => undefined)).toEqual([expect.stringContaining('closed is left out')]);
    } finally {
      chmodSync(closed, 0o755);
    }
  });

  it.skipIf(CANNOT_DENY_READS)('says once that the input itself cannot be read, and compiles it when it can', async () => {
    write('a.md', '# A');
    chmodSync(input, 0o000);
    try {
      await start();
      expect(said).toEqual([expect.stringMatching(/^Watcher error: <base>\/in is left out until it can be read: EACCES/), 'Initial compilation: 0 succeeded, 0 failed', '']);
      expect(await saidAfter(() => undefined)).toEqual([]);
    } finally {
      chmodSync(input, 0o755);
    }
    expect(await saidAfter(() => undefined)).toEqual(['[time] File added: a.md', RECOMPILED]);
  });

  it('names each directory the system will not watch, and counts those past its limit', async () => {
    await start();
    const refuse = (code: string, errno: number, ...names: string[]): void => {
      for (const name of names) asked.onUnwatched(safePath.join(input, name), watchError(code, errno));
    };
    expect(await saidAfter(() => {
      refuse('EACCES', -13, 'shut', 'closed');
      refuse('ENOSPC', -28, 'a', 'b', 'c');
    })).toEqual([
      'Watcher error: changes in <base>/in/shut are not seen: EACCES: refused, watch',
      'Watcher error: changes in <base>/in/closed are not seen: EACCES: refused, watch',
      'Watcher error: changes in 3 directories, the first of them <base>/in/a, are not seen: ENOSPC: refused, watch',
    ]);
    expect(await saidAfter(() => refuse('ENOSPC', -28, 'd'))).toEqual(['Watcher error: changes in <base>/in/d are not seen: ENOSPC: refused, watch']);
  });
});

/** What `fs.watch` throws. */
function watchError(code: string, errno: number): Error {
  return Object.assign(new Error(`${code}: refused, watch`), { code, errno, syscall: 'watch' });
}

describe('compileOnChange, over the real watch', () => {
  beforeEach(() => {
    watching.watch = (...given) => watching.real(...given);
  });

  it('compiles what the system says was saved', async () => {
    write('docs/a.md', '# A');
    await start('docs/**/*.md');
    await vi.waitUntil(() => {
      write('docs/b.md', '# B');
      return said.includes(RECOMPILED);
    }, PATIENCE);
    expect(said).toContain('[time] File added: docs/b.md');
    expect(compiled('docs/b.js')).toContain('# B');
  });

  it('watches, a directory at a time, only those the pattern looks in', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    write('docs/deep/a.md', '# A');
    write('node_modules/one/lib/readme.md', '# One');
    // The input, docs and docs/deep.
    expect(await countersMoved(['io.fs.watch'], () => start('docs/**/*.md'))).toEqual({ 'io.fs.watch': 3 });
  });
});

describe('the watch command', () => {
  it('passes the pattern on, waits for the watch to end, and exits 2 when it fails', async () => {
    const failing = Promise.withResolvers<void>();
    watching.watch = async (_root, options) => {
      asked = options;
      return { close: () => undefined, ended: failing.promise };
    };
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    const program = new Command();
    registerWatchCommand(program);
    const running = program.parseAsync(['watch', input, output, '--pattern', 'docs/*.md'], { from: 'user' });
    await vi.waitFor(() => expect(asked).toBeDefined(), PATIENCE);
    expect(['docs/a.md', 'a.md'].filter((path) => asked.concerns(path))).toEqual(['docs/a.md']);
    expect(exit).not.toHaveBeenCalled();
    failing.reject(new Error('the disk is gone'));
    await running;
    expect(said.at(-1)).toBe('Watcher error: the disk is gone');
    expect(exit).toHaveBeenCalledExactlyOnceWith(2);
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
