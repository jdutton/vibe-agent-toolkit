/**
 * The loop that hands every byte to a synchronous writer: `writeOutput`'s, apart from the descriptor
 * it writes to.
 */

import { isWouldBlockError } from '../../errors/errno-table.js';

/**
 * A synchronous write primitive: `(buffer, offset, length) => bytesWritten`.
 *
 * Matches `fs.writeSync`'s shape so the real one drops straight in, while a test
 * can supply one that returns short counts or throws EAGAIN on demand.
 */
export type SyncWriter = (buffer: Uint8Array, offset: number, length: number) => number;

/**
 * How many CONSECUTIVE EAGAIN retries — retries during which the writer accepted
 * zero bytes — are tolerated before the write is declared stalled.
 *
 * Consecutive, not cumulative: a large payload to a slow reader legitimately
 * EAGAINs thousands of times in total, and every one of those is followed by
 * progress. What is never legitimate is the pipe staying full while the process
 * on the other end takes nothing at all. Combined with the wait below, the
 * budget is roughly ten seconds of a completely stalled reader.
 */
const MAX_CONSECUTIVE_EAGAIN_RETRIES = 10_000;

/** Consecutive retries to spin on before sleeping between attempts. */
const EAGAIN_SPIN_RETRIES = 16;

/**
 * Sleep synchronously. Required because this whole path exists to run to
 * completion before `process.exit`, so it cannot yield to the event loop; a
 * timer would never fire. `Atomics.wait` on a never-notified buffer is the one
 * primitive that blocks the thread without burning CPU.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Spin for the first few retries — a draining pipe frees space in microseconds,
 * and paying a millisecond for that would be absurd — then back off to a real
 * sleep so a genuinely stalled reader is waited out rather than spun on.
 */
function defaultWaitBetweenRetries(consecutiveRetries: number): void {
  if (consecutiveRetries > EAGAIN_SPIN_RETRIES) sleepSync(1);
}

interface WriteAllSyncOptions {
  /** Override {@link MAX_CONSECUTIVE_EAGAIN_RETRIES}. Tests use a tiny budget. */
  maxConsecutiveRetries?: number;
  /** Override the backoff. Tests pass a no-op to drive the bound instantly. */
  waitBetweenRetries?: (consecutiveRetries: number) => void;
}

/**
 * Drive `write` until every byte of `buffer` has been accepted.
 *
 * Split out from `writeOutput` because the things that make this loop
 * necessary — a short write, and an EAGAIN retry on a momentarily-full
 * non-blocking pipe — are both hard to provoke on a real fd and trivial to state
 * against an injected writer. The descriptor's wiring is a one-liner there, so the
 * only part with branching logic is the part that can be unit tested.
 *
 * The EAGAIN retry is BOUNDED. A reader that stops draining without closing the
 * pipe (`vat … | consumer-that-wanders-off`) leaves it permanently full, so
 * every retry raises EAGAIN forever; an unbounded loop turns that into a hang
 * with no output and no error — strictly worse than the truncation this replaced.
 * Exhausting the budget throws, so the failure is visible and the exit code is
 * non-zero, rather than the bytes quietly going missing.
 *
 * @throws the underlying error for any failure other than EAGAIN; an `Error`
 * naming the unwritten remainder when the retry budget is exhausted.
 */
export function writeAllSync(
  write: SyncWriter,
  buffer: Uint8Array,
  options: WriteAllSyncOptions = {},
): void {
  const maxRetries = options.maxConsecutiveRetries ?? MAX_CONSECUTIVE_EAGAIN_RETRIES;
  const wait = options.waitBetweenRetries ?? defaultWaitBetweenRetries;

  let written = 0;
  let consecutiveRetries = 0;

  while (written < buffer.length) {
    try {
      const n = write(buffer, written, buffer.length - written);
      // A writer that reports no progress would spin forever. Treat it as a
      // failure rather than hang the CLI.
      if (n <= 0) {
        throw new Error(`Refusing to loop forever: writer accepted ${n} bytes of ${buffer.length - written} remaining`);
      }
      written += n;
      consecutiveRetries = 0;
    } catch (error) {
      // A non-blocking pipe whose buffer is momentarily full raises EAGAIN; a
      // reader that is draining will free space, so retry. Anything else is a
      // genuine write failure.
      if (!isWouldBlockError(error)) throw error;
      consecutiveRetries++;
      if (consecutiveRetries > maxRetries) {
        throw new Error(
          `Write stalled: ${maxRetries} consecutive EAGAIN retries with no progress after ${written} of ${buffer.length} bytes. The reader is not draining the pipe.`,
        );
      }
      wait(consecutiveRetries);
    }
  }
}
