import type { RealPath, RunRoot } from '../../src/projection/identity.js';

/** A run's root that is on no disk, so nothing settles it: `real` is taken to be a real path. */
export function rootAt(real: string, { typed = real, id = 'r' }: { readonly typed?: string; readonly id?: string } = {}): RunRoot {
  return { id, real: real as RealPath, typed };
}
