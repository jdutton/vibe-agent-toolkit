/**
 * What the tests that start real children, or patch `node:child_process`, share.
 */

/** Arguments that make `node` exit at once. */
export const QUIT = ['-e', '0'];

/** Wait for a child to close (or fail to start). */
export async function closed(child: { on(event: 'close' | 'error', listener: () => void): unknown }): Promise<void> {
  await new Promise<void>((resolve) => {
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
}

/**
 * A node module, as a `vi.mock` factory returns it, with `members` replaced on its default object:
 * the io primitives call node functions on the default object at call time, so that is what a
 * double must patch.
 */
export function withDefaultMembers<M extends { default: object }>(original: M, members: Partial<M['default']>): M {
  return { ...original, default: { ...original.default, ...members } };
}
