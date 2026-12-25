/**
 * A worker thread's io, on its way to the thread that started it: the one shape every reply carries,
 * its counts and its times together, so neither can be handed over without the other.
 *
 * The parent says whether io is timed when it starts the thread ({@link ioIsTimed}), the worker
 * defers at startup ({@link deferWorkerIo}) and takes what it did with each reply
 * ({@link takeWorkerIo}), and the parent settles it ({@link settleWorkerIo}). Outside io, like
 * `exit-dumps.ts`, because it joins the counting core to the timing one.
 *
 * An entry of its own (`utils/worker-io`) and on no other: lint refuses an import of that entry to
 * every file but the parse pool and its worker, the two ends of the reply, and those two may import
 * it statically only. The io module's own helper thread (`io/fs/open-ahead.ts`) is its other user.
 */

import { checkedIoTime, ioTimer, type IoTimeRow } from './io/place/io-timing.js';
import { countIo, deferIoCounting, type IoCounter, type IoTally, settleIoTally, takeIoTally } from './work-counters.js';

declare const sealed: unique symbol;

/** A thread's io times, whose numbers this module alone reads. */
interface SealedIoTime {
  readonly [sealed]: true;
}

/** The io one thread did since its last reply. */
export interface WorkerIo {
  readonly counts: IoTally;
  /** `null` when io is not timed: said, never left out. For the exit dump alone, so its type shows no number. */
  readonly time: SealedIoTime | null;
}

/** Whether this thread times its io: what it tells each thread it starts. */
export function ioIsTimed(): boolean {
  return ioTimer.on;
}

/**
 * Declare, once at a worker's startup, that this thread's io is its parent's to count.
 *
 * @param timed - Whether the parent times io ({@link ioIsTimed})
 */
export function deferWorkerIo(timed: boolean): void {
  deferIoCounting();
  if (timed) ioTimer.start();
}

/**
 * Drain this thread's io since the last take.
 *
 * @throws Error on a thread that never deferred ({@link deferWorkerIo}), with nothing drained
 */
export function takeWorkerIo(): WorkerIo {
  const counts = takeIoTally();
  return { counts, time: ioTimer.take() as unknown as SealedIoTime | null };
}

/** Put back what was taken for a reply that could not be posted: it goes with the next one. */
export function giveBackWorkerIo(io: WorkerIo): void {
  for (const [counter, n] of Object.entries(io.counts)) countIo(counter as IoCounter, n);
  ioTimer.giveBack(io.time as unknown as readonly IoTimeRow[] | null);
}

/**
 * Add a worker's io to this thread's: its counts to the counters, its time under workers. Both are
 * checked before either is added.
 *
 * @param io - What the worker sent, unchecked
 * @throws TypeError when it does not carry both, or its time is none; RangeError for a count that is not an io count
 */
export function settleWorkerIo(io: unknown): void {
  if (typeof io !== 'object' || io === null || !('counts' in io) || !('time' in io)) {
    throw new TypeError("a worker's io must carry its counts and its time");
  }
  const time = checkedIoTime(io.time);
  settleIoTally(io.counts);
  ioTimer.settle(time);
}
