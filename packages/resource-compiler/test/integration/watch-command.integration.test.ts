/**
 * What `watch` compiles, and says, when files change. The pause between two looks is the test's: each
 * ends when the test says so, so nothing here waits for time to pass, but the one test of the real process.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { atLeastTierTimeout, CANNOT_DENY_READS, NODE_EXECUTABLE, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { compileOnChange, pauseAfter, registerWatchCommand } from '../../src/cli/watch-command.js';

/** For what another process does, on a loaded machine. */
const PATIENCE = { timeout: atLeastTierTimeout(inject('tierTestTimeout'), 20_000), interval: 10 };

const scratch = tempDirTracker('watch-command-');
let base: string;
let input: string;
let output: string;
let said: string[];
/** The pause the watch is in: ends it, and resolves when the next one begins. */
let look: () => Promise<void>;
/** When the next file is written, in seconds: two writes are never at the same time, however coarse the disk's clock. */
let now: number;
let child: ChildProcess | undefined;

beforeEach(() => {
  base = scratch.create();
  input = safePath.join(base, 'in');
  output = safePath.join(base, 'out');
  mkdirSyncReal(input);
  said = [];
  now = 1_000_000_000;
  const say = (...parts: unknown[]): void => {
    // The time of day is not the subject.
    said.push(parts.join(' ').replace(/^\[[^\]]*\]/u, '[time]').replaceAll(base, '<base>'));
  };
  vi.spyOn(console, 'log').mockImplementation(say);
  vi.spyOn(console, 'error').mockImplementation(say);
});
afterEach(() => {
  // However its test ended.
  child?.kill('SIGKILL');
  child = undefined;
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

const write = (name: string, text: string): void => {
  const path = safePath.join(input, name);
  mkdirSyncReal(safePath.join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  now += 1;
  utimesSync(path, now, now);
};
const compiled = (name: string): string => readFileSync(safePath.join(output, name), 'utf8');

/** Start the watch, its first look taken. */
async function start(pattern = '**/*.md', inputDir = input): Promise<void> {
  let paused = Promise.withResolvers<void>();
  let resume = Promise.withResolvers<void>();
  const running = compileOnChange({ inputDir, outputDir: output, pattern }, () => {
    paused.resolve();
    return resume.promise;
  });
  look = async () => {
    const pause = resume;
    paused = Promise.withResolvers();
    resume = Promise.withResolvers();
    pause.resolve();
    await Promise.race([paused.promise, running]);
  };
  await Promise.race([paused.promise, running]);
}

/** Do `change`, and have the watch look: what it said. */
async function saidAfter(change: () => void): Promise<string[]> {
  const from = said.length;
  change();
  await look();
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

describe('compileOnChange, whatever way a change is made', () => {
  const capability = symlinkCapability();
  const at = (...names: string[]): string => safePath.join(base, ...names);
  const link = (target: string, path: string, type: 'dir' | 'file' = 'dir'): void => {
    if (capability !== null) createSymlink(capability, target, path, type);
  };
  const changed = (file: string): string[] => [`[time] File changed: ${file}`, RECOMPILED];
  const GONE = 'Note: <base>/in is not there: waiting for it';

  interface Case {
    /** Beside `in/a.md`, `# A`. */
    readonly given?: () => void;
    readonly pattern?: string;
    /** Each change, one look after it, and what that said. */
    readonly steps: readonly (readonly [change: () => void, said: readonly string[]])[];
  }
  const CASES: Record<string, Case> = {
    'an edit that leaves the length as it was': { steps: [[() => write('a.md', '# B'), changed('a.md')]] },
    'a save by a rename over the file': {
      steps: [[() => { write('a.tmp', '# B'); renameSync(at('in/a.tmp'), at('in/a.md')); }, changed('a.md')]],
    },
    'a rename': { steps: [[() => renameSync(at('in/a.md'), at('in/b.md')), ['[time] File removed: a.md', '[time] File added: b.md', RECOMPILED]]] },
    'the input removed, then made again': {
      steps: [
        [() => rmSync(input, { recursive: true }), [GONE, '[time] File removed: a.md']],
        [() => write('a.md', '# A'), ['[time] File added: a.md', RECOMPILED]],
        [() => write('a.md', '# B'), changed('a.md')],
      ],
    },
    'an edit outside the input, which the pattern climbs to': {
      given: () => write('../beside/x.md', '# X'),
      pattern: '../beside/*.md',
      steps: [[() => write('../beside/x.md', '# Y'), changed('../beside/x.md')]],
    },
  };
  const LINK_CASES: Record<string, Case> = {
    'an edit to the file a link leads to': {
      given: () => { write('../beside/x.md', '# X'); link(at('beside/x.md'), at('in/linked.md'), 'file'); },
      steps: [[() => write('../beside/x.md', '# Y'), changed('linked.md')]],
    },
    'a link to a file pointed elsewhere, and an edit there': {
      given: () => { write('../one.txt', '# 1'); write('../two.txt', '# 2'); link(at('one.txt'), at('in/linked.md'), 'file'); },
      steps: [
        [() => { rmSync(at('in/linked.md')); rmSync(at('one.txt')); link(at('two.txt'), at('in/linked.md'), 'file'); }, changed('linked.md')],
        [() => write('../two.txt', '# 3'), changed('linked.md')],
      ],
    },
    'an edit to the file a link inside the input leads to': {
      given: () => { write('kept/x.txt', '# X'); link(at('in/kept/x.txt'), at('in/linked.md'), 'file'); },
      steps: [[() => write('kept/x.txt', '# Y'), changed('linked.md')]],
    },
    'an edit behind a linked folder': {
      given: () => { write('../beside/x.md', '# X'); link(at('beside'), at('in/docs')); },
      pattern: 'docs/*.md',
      steps: [[() => write('../beside/x.md', '# Y'), changed('docs/x.md')]],
    },
    'the input, a link, pointed elsewhere, and an edit there': {
      given: () => {
        write('../two/a.md', '# 2');
        renameSync(input, at('one'));
        link(at('one'), input);
      },
      steps: [
        [() => { rmSync(input); link(at('two'), input); }, changed('a.md')],
        [() => rmSync(at('one'), { recursive: true }), []],
        [() => write('../two/a.md', '# 3'), changed('a.md')],
      ],
    },
  };

  const check = async ({ given, pattern, steps }: Case): Promise<void> => {
    write('a.md', '# A');
    given?.();
    await start(pattern);
    for (const [change, expected] of steps) expect(await saidAfter(change)).toEqual(expected);
    // Seen once.
    expect(await saidAfter(() => undefined)).toEqual([]);
  };
  it.each(Object.entries(CASES))('sees %s', async (_what, row) => { await check(row); });
  it.skipIf(capability === null).each(Object.entries(LINK_CASES))('sees %s', async (_what, row) => { await check(row); });

  it.skipIf(CANNOT_DENY_READS || capability === null)('calls nothing removed below a folder that cannot be read, a pattern climbing out of a linked input', async () => {
    write('../closed/x.md', '# X');
    renameSync(input, at('real'));
    link(at('real'), input);
    await start('../closed/*.md');
    chmodSync(at('closed'), 0o000);
    try {
      expect(await saidAfter(() => undefined)).toEqual([expect.stringMatching(/^Watcher error: <base>\/closed is left out until it can be read: EACCES/)]);
      expect(await saidAfter(() => undefined)).toEqual([]);
    } finally {
      chmodSync(at('closed'), 0o755);
    }
    expect(await saidAfter(() => write('../closed/x.md', '# Y'))).toEqual(changed('../closed/x.md'));
  });
});

describe('compileOnChange, what it cannot read', () => {
  it.skipIf(CANNOT_DENY_READS)('names a directory it cannot read once, compiles the rest, and does not call its files removed', async () => {
    write('closed/a.md', '# A');
    write('b.md', '# B');
    const closed = safePath.join(input, 'closed');
    await start();
    try {
      chmodSync(closed, 0o000);
      const lines = await saidAfter(() => {
        write('c.md', '# C');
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
});

it('pauses a second between two looks, or twenty times what the last one took', () => {
  expect([0, 50, 51, 3000].map((looked) => pauseAfter(looked))).toEqual([1000, 1000, 1020, 60_000]);
});

describe('the watch command', () => {
  it('says why it cannot go on, and exits 2', async () => {
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    const program = new Command();
    registerWatchCommand(program);
    await program.parseAsync(['watch', input, output, '--pattern', 'a'.repeat(70_000)], { from: 'user' });
    expect(said.at(-1)).toBe('Watcher error: pattern is too long');
    expect(exit).toHaveBeenCalledExactlyOnceWith(2);
  });
});

describe('vat-compile-resources watch', () => {
  it('compiles, sees a change, and ends on a signal', async () => {
    write('a.md', '# A');
    const bin = safePath.join(import.meta.dirname, '../../bin/vat-compile-resources');
    const running = spawn(NODE_EXECUTABLE, [bin, 'watch', input, output], { stdio: ['ignore', 'pipe', 'inherit'] });
    child = running;
    let ended: unknown[] | undefined;
    running.once('exit', (...how) => { ended = how; });
    const lines: string[] = [];
    createInterface({ input: running.stdout }).on('line', (line) => lines.push(line));
    const has = (text: string): boolean => lines.some((line) => line.includes(text));
    await vi.waitUntil(() => has('Initial compilation: 1 succeeded, 0 failed'), PATIENCE);
    write('b.md', '# B');
    await vi.waitUntil(() => has('File added: b.md'), PATIENCE);
    running.kill('SIGTERM');
    await vi.waitUntil(() => ended !== undefined, PATIENCE);
    expect(ended).toEqual([null, 'SIGTERM']);
    // Windows ends a process from outside without a word to it.
    await vi.waitUntil(() => process.platform === 'win32' || has('Stopping file watcher...'), PATIENCE);
  });
});
