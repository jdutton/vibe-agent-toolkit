/**
 * When a reader signals its child, over a child that is only its streams and events. What git
 * answers is `integration/git-object-reader.integration.test.ts`'s.
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { afterEach, expect, it, vi } from 'vitest';

import { GitObjectReadError, openGitObjectReaders } from '../src/io/git/git-object-reader.js';
import * as gitPrimitives from '../src/io/git/primitives.js';

const ASKED = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** A child that is running and answers nothing by itself; it ends when it is signalled. */
class QuietChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    setImmediate(() => this.emit('close', null, signal));
    return true;
  });
}

/** One read owed by a {@link QuietChild}. */
function owedRead(): { child: QuietChild; readers: ReturnType<typeof openGitObjectReaders>; read: Promise<Uint8Array> } {
  const child = new QuietChild();
  vi.spyOn(gitPrimitives, 'spawnGitObjectReader').mockReturnValue(child as unknown as ChildProcess);
  const readers = openGitObjectReaders({ gitVersion: [2, 50] });
  return { child, readers, read: readers.read('/repository', ASKED) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('stops a child whose answer is for an object it was not asked, and believes none of it', async () => {
  const { child, readers, read } = owedRead();
  child.stdout.emit('data', Buffer.from(`${OTHER} blob 3\nabc\n`));

  await expect(read).rejects.toThrow(`an answer for ${OTHER} when ${ASKED} was owed`);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  await readers.close();
});

it('stops a running child on close, and settles once it has ended', async () => {
  const { child, readers, read } = owedRead();
  const refused = expect(read).rejects.toBeInstanceOf(GitObjectReadError);
  let ended = false;
  child.once('close', () => { ended = true; });
  await readers.close();

  await refused;
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  expect(ended).toBe(true);
});
