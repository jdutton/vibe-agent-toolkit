/**
 * How far a run moved the work counters: how a suite shows that a module's I/O goes through the
 * counted io module, and with which purpose.
 *
 * Framework-free, like everything under `testing/`: no `vitest` import.
 */

import { withPlaceKindSnapshot } from '../io/fs/link-following.js';
import { mkdirSyncReal } from '../io/fs/path-io.js';
import { outside } from '../io/fs/primitives.js';
import { safePath } from '../path-core.js';
import { IO_COUNTER_NAMES, type IoCounter, readWorkCounters, type WorkCounter } from '../work-counters.js';

/**
 * Run `run` and answer how far it moved each counter in `names`, the unmoved ones at 0.
 *
 * @param names - The counters asked about
 * @param run - The work; its promise is awaited
 * @returns Each one's movement
 */
export async function countersMoved<Name extends WorkCounter>(names: readonly Name[], run: () => unknown): Promise<Readonly<Record<Name, number>>> {
  const before = readWorkCounters();
  await run();
  const after = readWorkCounters();
  return Object.fromEntries(names.map((name) => [name, after[name] - before[name]])) as Record<Name, number>;
}

/**
 * {@link countersMoved} for every io counter.
 *
 * @param run - The work; its promise is awaited
 * @returns Each io counter's movement
 */
export async function ioMovedBy(run: () => unknown): Promise<Readonly<Record<IoCounter, number>>> {
  return await countersMoved(IO_COUNTER_NAMES, run);
}

/**
 * The io operations `run` counted on VAT's own state, with a project directory beside that state as
 * the root: an operation on the state that states no purpose is then unintended, as it is in a run
 * over a project.
 *
 * @param scratch - The test's directory, which holds the state and gets a `project` directory
 * @param run - The work; its promise is awaited
 * @returns The counters that moved, with how much; byte counts are left out
 */
export async function ioBesideProject(scratch: string, run: () => unknown): Promise<Readonly<Partial<Record<IoCounter, number>>>> {
  const project = mkdirSyncReal(safePath.join(scratch, 'project'), { recursive: true });
  return await withPlaceKindSnapshot(project, async () => {
    // Counting resolves VAT's state roots once per process, and counts that; have it done first.
    outside.lstatSync('vatState', scratch);
    const moved = await ioMovedBy(run);
    return Object.fromEntries(Object.entries(moved).filter(([name, count]) => count !== 0 && !name.endsWith('Bytes')));
  });
}
