/** The work counters a run moved. */

import { IO_COUNTER_NAMES, readWorkCounters, type IoCounter, type WorkCounter } from '@vibe-agent-toolkit/utils';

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

/** {@link countersMoved} for every io counter: how a test shows that a module's I/O goes through the counted io module. */
export async function ioMovedBy(run: () => unknown): Promise<Readonly<Record<IoCounter, number>>> {
  return await countersMoved(IO_COUNTER_NAMES, run);
}
