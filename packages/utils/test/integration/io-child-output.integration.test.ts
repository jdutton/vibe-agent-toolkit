/**
 * `openChildOutput`: the file a child writes its output to and this process copies from. No file
 * descriptor leaves io: the child gets the write end through an opaque slot only `spawn` unwraps,
 * and each end is closed once, whatever else failed. Its counts are held by
 * `io-primitives-count.integration.test.ts`. Integration tier: a real child writes a real file.
 */

import nodeChildProcess from 'node:child_process';
import nodeFs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { openChildOutput, spawn } from '../../src/io/process/primitives.js';
import { safePath } from '../../src/path-core.js';
import { registerScratchTmpdir } from '../../src/testing/temp-dir.js';
import { closed } from '../helpers/children.js';

const scratch = registerScratchTmpdir('io-child-output-', { beforeEach, afterEach });

/** Every descriptor `openSync` answered since the spy was made. */
function descriptorsOf(open: { mock: { results: { type: string; value?: unknown }[] } }): number[] {
  return open.mock.results.flatMap(({ type, value }) => (type === 'return' && typeof value === 'number' ? [value] : []));
}

describe('openChildOutput', () => {
  let path = '';
  beforeEach(() => {
    path = safePath.join(scratch(), 'stderr.log');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Everything `output` holds past `position`, and the offset the copy answered. */
  const copied = (output: ReturnType<typeof openChildOutput>, position: number): { text: string; next: number } => {
    const chunks: Buffer[] = [];
    const next = output.copyFrom(position, (chunk) => chunks.push(chunk));
    return { text: Buffer.concat(chunks).toString('utf-8'), next };
  };

  it("spawn hands a child the slot's write end, and what the child wrote is copied after it is closed here", async () => {
    const output = openChildOutput('vatState', path);
    const child = spawn(process.execPath, ['-e', "process.stderr.write('from the child')"], { stdio: ['ignore', 'ignore', output.slot] });
    output.closeWriteEnd();
    await closed(child);
    expect(copied(output, 0)).toEqual({ text: 'from the child', next: 14 });
    output.closeReadEnd();
  });

  it('copies from the offset it is given, and answers the same offset when nothing is past it', () => {
    const output = openChildOutput('vatState', path);
    nodeFs.writeFileSync(path, 'one two');
    expect(copied(output, 4)).toEqual({ text: 'two', next: 7 });
    expect(copied(output, 7)).toEqual({ text: '', next: 7 });
    nodeFs.appendFileSync(path, ' three');
    expect(copied(output, 7)).toEqual({ text: ' three', next: 13 });
    output.closeWriteEnd();
    output.closeReadEnd();
  });

  it('copies a backlog longer than one read whole, each chunk a buffer the caller may keep', () => {
    const output = openChildOutput('vatState', path);
    const backlog = `${'a'.repeat(64 * 1024)}${'b'.repeat(64 * 1024)}c`;
    nodeFs.writeFileSync(path, backlog);
    const { text, next } = copied(output, 0);
    expect(next).toBe(backlog.length);
    expect(text === backlog, 'every chunk still holds what it was handed with').toBe(true);
    output.closeWriteEnd();
    output.closeReadEnd();
  });

  it.skipIf(process.platform === 'win32')('is readable by this user alone', () => {
    const output = openChildOutput('vatState', path);
    expect(nodeFs.statSync(path).mode & 0o777).toBe(0o600);
    output.closeWriteEnd();
    output.closeReadEnd();
  });

  // An existing file keeps its own mode and a link names a file elsewhere: neither may receive the output.
  it('refuses a file already at the path, and leaves it as it was', () => {
    nodeFs.writeFileSync(path, 'already here', { mode: 0o644 });
    expect(() => openChildOutput('vatState', path)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(nodeFs.readFileSync(path, 'utf-8')).toBe('already here');
  });

  it('refuses a link already at the path, and leaves its target as it was', ({ skip }) => {
    const cap = symlinkCapability() ?? skip('host cannot create symlinks');
    const target = safePath.join(scratch(), 'elsewhere.txt');
    nodeFs.writeFileSync(target, 'elsewhere');
    createSymlink(cap, target, path, 'file');
    expect(() => openChildOutput('vatState', path)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(nodeFs.readFileSync(target, 'utf-8')).toBe('elsewhere');
  });

  it('closes the write end when the read end cannot be opened, and throws that error', () => {
    const realOpen = nodeFs.openSync;
    const refused = Object.assign(new Error('EMFILE: too many open files, open'), { code: 'EMFILE' });
    const open = vi.spyOn(nodeFs, 'openSync').mockImplementation((...args: Parameters<typeof realOpen>) => {
      if (args[1] === 'r') throw refused;
      return realOpen(...args);
    });
    const close = vi.spyOn(nodeFs, 'closeSync');
    expect(() => openChildOutput('vatState', path)).toThrow(refused);
    const opened = descriptorsOf(open);
    expect(opened).toHaveLength(1);
    expect(close.mock.calls).toEqual([opened]);
  });

  it('closes each end once, however often it is asked', () => {
    const open = vi.spyOn(nodeFs, 'openSync');
    const close = vi.spyOn(nodeFs, 'closeSync');
    const output = openChildOutput('vatState', path);
    const [writeEnd, readEnd] = descriptorsOf(open);
    output.closeWriteEnd();
    expect(close.mock.calls).toEqual([[writeEnd]]);
    output.closeWriteEnd();
    output.closeReadEnd();
    output.closeReadEnd();
    expect(close.mock.calls).toEqual([[writeEnd], [readEnd]]);
  });

  it('shows no descriptor, on itself or on its slot', () => {
    const output = openChildOutput('vatState', path);
    expect(Object.values(output).filter((value) => typeof value === 'number')).toEqual([]);
    expect(Reflect.ownKeys(output.slot)).toEqual(['kind']);
    expect(Object.isFrozen(output.slot)).toBe(true);
    output.closeWriteEnd();
    output.closeReadEnd();
  });

  // The number of a closed descriptor may already name another file: neither end is used after its close.
  it('refuses a spawn into a closed write end and a copy from a closed read end', () => {
    const start = vi.spyOn(nodeChildProcess, 'spawn');
    const read = vi.spyOn(nodeFs, 'readSync');
    const output = openChildOutput('vatState', path);
    output.closeWriteEnd();
    output.closeReadEnd();
    expect(() => spawn(process.execPath, ['-e', '0'], { stdio: ['ignore', 'ignore', output.slot] })).toThrow(/write end is closed/u);
    expect(() => output.copyFrom(0, () => undefined)).toThrow(/read end is closed/u);
    expect(start).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
