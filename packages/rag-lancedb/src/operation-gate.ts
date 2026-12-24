/**
 * Orders one provider's operations. Shared ones overlap; an exclusive one waits for all called before
 * it, and all called after it wait for it, whether or not any of them fails.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** The shared operations called between two exclusive ones. */
interface Span {
  /** Settles, never rejects, once the exclusive operation before them has. */
  readonly opened: Promise<unknown>;
  readonly running: Set<Promise<unknown>>;
}

/** The operation some code runs inside. */
interface Caller {
  readonly span: Span;
  readonly exclusive: boolean;
  /** False once it has settled: code it left behind is then a caller like any other. */
  live: boolean;
}

/** Every operation of `span` is over, including those its own operations called meanwhile. */
async function drained(span: Span): Promise<void> {
  if (span.running.size === 0) return;
  await Promise.allSettled(span.running);
  await drained(span);
}

export class OperationGate {
  private readonly caller = new AsyncLocalStorage<Caller | undefined>();
  private span: Span = { opened: Promise.resolve(), running: new Set() };

  /**
   * Run an operation that may overlap others. Called from inside another shared one, it belongs to that
   * one and does not queue: behind a waiting exclusive one, the two would wait for each other.
   */
  async shared<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const caller = this.liveCaller();
    if (caller?.exclusive) throw this.refusal(name);
    const span = caller?.span ?? this.span;
    const result = span.opened.then(() => this.run({ span, exclusive: false, live: true }, operation));
    span.running.add(result);
    try {
      return await result;
    } finally {
      span.running.delete(result);
    }
  }

  /**
   * Run an operation that nothing may overlap.
   *
   * @throws {Error} when called from inside another operation, which it would have to wait for
   */
  async exclusive<T>(name: string, operation: () => Promise<T>): Promise<T> {
    if (this.liveCaller()) throw this.refusal(name);
    const before = this.span;
    const result = before.opened
      .then(() => drained(before))
      .then(() => this.run({ span: before, exclusive: true, live: true }, operation));
    this.span = { opened: Promise.allSettled([result]), running: new Set() };
    return await result;
  }

  /** Run a callback nothing waits for: what it calls queues, as a call from outside does. */
  detached(callback: () => void): void {
    this.caller.run(undefined, callback);
  }

  private liveCaller(): Caller | undefined {
    const caller = this.caller.getStore();
    return caller?.live ? caller : undefined;
  }

  private async run<T>(caller: Caller, operation: () => Promise<T>): Promise<T> {
    try {
      return await this.caller.run(caller, operation);
    } finally {
      caller.live = false;
    }
  }

  private refusal(name: string): Error {
    return new Error(
      `${name}() was called from inside an operation of the same provider (by its embedding provider), and each ` +
        'would wait for the other. Call it once that operation has settled.',
    );
  }
}
