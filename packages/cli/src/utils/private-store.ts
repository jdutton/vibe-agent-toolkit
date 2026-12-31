/**
 * The file a run keeps its row sets in when the projection store cannot: another run pushed them
 * out, or the store failed. It is a store of its own in a fresh directory, bounded by the disk alone,
 * read and written as the machine's store is, and deleted when the run is done with it.
 *
 * The directory goes however this process ends, except where none of its code runs: a SIGKILL, or a
 * crash of the process, such as running out of heap. A supervised run is ended by a SIGKILL, so its file
 * lies in the directory its supervisor removes.
 *
 * 🚨 The signal guard ends with the work, and the work must end before any of the caller's SQL runs:
 * a process with a handler installed cannot be interrupted inside a statement (see `check.ts`). A
 * signal that comes while the work holds the thread waits for the event loop, which is turned before
 * the guard ends: removed first, the guard would take the signal with it.
 */

import type { FactStore } from '@vibe-agent-toolkit/resources';
import { ExitCode } from '@vibe-agent-toolkit/schema';
import { disposeTempDirSync } from '@vibe-agent-toolkit/utils/io';
import { handleTerminatingSignals } from '@vibe-agent-toolkit/utils/process';

import { errorMessageOf } from './command-refusal.js';
import { turnEventLoop } from './event-loop.js';
import { noticeToOperator } from './operator-notices.js';

/**
 * Run `work` with a private store, and delete it however that ends.
 *
 * @param options - The store
 * @param options.parent - The directory its own is made in: the OS temp directory, or one in it
 * @param options.open - Makes a directory under the parent and opens a store in it, naming the directory
 *   to `made` in the same turn as it makes it, so no signal finds one nobody knows of
 * @param work - Given the store
 * @returns What `work` returned
 */
export async function withPrivateStore<T>(
  options: { readonly parent: string; readonly open: (parent: string, made: (directory: string) => void) => Promise<FactStore> },
  work: (store: FactStore) => Promise<T>,
): Promise<T> {
  let directory: string | undefined;
  let store: FactStore | undefined;
  // Synchronous, so it finishes inside a signal's own turn and inside `exit`.
  const takeDown = (): void => {
    if (directory === undefined) return;
    const made = directory;
    directory = undefined;
    // Closed first: Windows deletes no open file. How the close went says nothing of a file that is going.
    store?.close().catch(() => undefined);
    const leftover = disposeTempDirSync(made);
    if (leftover !== undefined) noticeToOperator('storeLost', errorMessageOf(leftover), made);
  };
  const signals = handleTerminatingSignals({ cleanup: takeDown, fallbackExitCode: ExitCode.ERROR });
  process.once('exit', takeDown);
  try {
    store = await options.open(options.parent, (made) => { directory = made; });
    return await work(store);
  } finally {
    takeDown();
    process.off('exit', takeDown);
    await turnEventLoop();
    await signals.releaseOrAwaitEnding();
  }
}
