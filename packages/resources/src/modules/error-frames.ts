/** Where the errors of one context were made, for whoever tells an author the line. */

/** The places a throw passed, the innermost first. */
export type Frames = readonly (readonly [path: string, line: number, column: number])[];

/** What tells the errors of the context it was made in. Reading either may run a module's code, which may throw. */
export interface ErrorsOfContext {
  readonly isOne: (thrown: unknown) => boolean;
  /** @returns Where it was made, or nothing if it is none of this context's */
  readonly framesOf: (thrown: unknown) => Frames | undefined;
  /** The functions that every error of the context holds, to be frozen: no property of a global leads to them. */
  readonly shared: readonly unknown[];
}

/**
 * Has the engine hand over the frames of each error of a context. It is compiled into the context before anything else
 * runs there, so, as `insideContext`, it can name nothing outside itself.
 */
export function errorsOfContext(): ErrorsOfContext {
  const made = new WeakMap<object, [string, number, number][]>();
  const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;
  Error.stackTraceLimit = 100;
  // A module may call it itself, with anything.
  Error.prepareStackTrace = (error: unknown, frames: unknown) => {
    const places: [string, number, number][] = [];
    if (Array.isArray(frames)) {
      for (let index = 0; index < frames.length && index < 100; index += 1) {
        const frame = frames[index] as NodeJS.CallSite;
        const [path, line, column] = [frame.getFileName(), frame.getLineNumber(), frame.getColumnNumber()];
        if (typeof path === 'string' && typeof line === 'number' && typeof column === 'number') places.push([path, line, column]);
      }
    }
    if (isObject(error)) made.set(error, places);
    const { name, message } = error as Error;
    return `${String(name)}: ${String(message)}`;
  };
  return {
    isOne: (thrown) => thrown instanceof Error,
    framesOf: (thrown) => (isObject(thrown) ? made.get(thrown) : undefined),
    shared: Object.values(Object.getOwnPropertyDescriptor(new Error('Read for its stack'), 'stack') ?? {}) as unknown[],
  };
}
