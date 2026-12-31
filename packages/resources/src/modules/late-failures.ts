/** What a module's promises fail with after the call that made them has returned. */

import { setImmediate as nextTurn } from 'node:timers/promises';

/** What a promise failed with, unread, and the promise's own prototype, by which its context is known. */
export interface LateFailure { readonly reason: unknown; readonly of: object | null }

export class LateFailures {
  #kept: LateFailure[] = [];

  /**
   * A listener for `unhandledRejection`. A promise of a module is of its own context, never of this thread's `Promise`.
   * The promise is always the engine's own object, so asking for its prototype runs no code; the reason is not read.
   *
   * @throws The reason of any other, which is a fault of VAT's own: a thread ends with it, as it would with no listener
   */
  readonly keep = (reason: unknown, promise: unknown): void => {
    const of = Object.getPrototypeOf(promise) as object | null;
    if (of === Promise.prototype) throw reason;
    this.#kept.push({ reason, of });
  };

  /** Gives the event its turn, and returns what came of it since it was last asked. */
  readonly next = async (): Promise<readonly LateFailure[]> => {
    await nextTurn();
    const kept = this.#kept;
    this.#kept = [];
    return kept;
  };
}
