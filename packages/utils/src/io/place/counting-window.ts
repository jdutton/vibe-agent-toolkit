/**
 * The window counting's OWN I/O runs in: the realpaths of VAT's state roots (temp, cache) that
 * `io/place/primitives.ts` makes only to classify. They answer nothing the caller asked, so a fault
 * harness must not trace them: one injected there proves only that counting swallows a fault, and
 * makes the matrix pay for injections no product path can meet. `testing/fault-fs.ts` reads
 * {@link inCountingWindow} and passes every call made inside it straight through, untraced.
 *
 * The depth is held under a `Symbol.for` key on `globalThis`, so a `dist` copy and a `src` copy of
 * this module (a harness from one, the code under test from the other) share one window.
 */

const WINDOW_KEY = Symbol.for('vat.io.counting-window');

interface Window {
  depth: number;
}

interface Holder {
  [WINDOW_KEY]?: Window;
}

function window(): Window {
  const existing = (globalThis as Holder)[WINDOW_KEY];
  if (existing !== undefined) return existing;
  const created: Window = { depth: 0 };
  (globalThis as Holder)[WINDOW_KEY] = created;
  return created;
}

/**
 * Run `work`, synchronous fs calls counting makes for itself, inside the window.
 *
 * @param work - Synchronous: an asynchronous call would return to the event loop outside the window
 * @returns Whatever `work` returned
 */
export function asCountingsOwnIo<T>(work: () => T): T {
  const held = window();
  held.depth += 1;
  try {
    return work();
  } finally {
    held.depth -= 1;
  }
}

/** Whether a call is being made inside {@link asCountingsOwnIo}. */
export function inCountingWindow(): boolean {
  return window().depth > 0;
}
