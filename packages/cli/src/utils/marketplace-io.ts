/**
 * The marketplace build's filesystem work, classified by the tree it touches.
 *
 * A copy reads one tree and writes another, and its errno cannot say which: `EACCES`
 * is raised for an unreadable LICENSE and for a read-only `dist/` alike. So every read
 * is classified on the side of the tree it reads (the build's INPUT is `source`; a tree
 * the run itself wrote earlier is `destination`), and only a write is left to the
 * marketplace tree's own boundary (a `destination` fault). The refusal table decides
 * the code; neither is a defect in VAT. The tree written into is the marketplace's
 * staged tree (see `buildMarketplace`): nothing here touches the built marketplace.
 */

import { type FsFaultContext, type FsSide, withFsFault } from '@vibe-agent-toolkit/utils';
import { copyRegularFile, copyTree, proveTreeReadable, writeFileUnder } from '@vibe-agent-toolkit/utils/io';

import { shippedFile, type ShippedInput } from './shipped-input.js';

/**
 * One write into the marketplace tree this build owns (`dist/.claude/plugins/…`, staged): a
 * raw fault the OS raises is a `destination` fault, naming what it was doing. An already
 * classified fault (a refused read), a coded refusal, and a non-filesystem throw pass
 * through untouched.
 *
 * @param what - Completes "Could not …", naming the path
 */
export function writingMarketplace<T>(what: string, write: () => Promise<T>): Promise<T> {
  return withFsFault({ side: 'destination', action: what }, write);
}

/**
 * Write text this run composed: a manifest VAT generates, or what it read of a file that ships. A regular file of the
 * name is replaced, and nothing is written over or through a link the tree holds.
 *
 * @param target - As {@link copyFileIntoMarketplace}'s
 * @param writing - What a refusal of the tree's layout says was being written
 * @param fault - What a fault of the write is
 */
export function writeComposed(target: { readonly root: string; readonly relative: string }, text: string, writing: string, fault: FsFaultContext): Promise<void> {
  return withFsFault(fault, () => writeFileUnder(target.root, target.relative, text, { existing: 'replace', writing }));
}

/**
 * Copy one file of the build's INPUT into the marketplace tree: the read is the
 * source's (opened without blocking — a named pipe is refused, never waited on),
 * the write the destination's.
 *
 * The tree already holds what earlier phases copied into it, links kept as links, so the
 * copy is made the one way a file is made there (`copyRegularFile`): every directory on the
 * way must be a real one, and the file is created exclusively. A regular file already at the
 * name is replaced (a later `files[]` entry over an earlier one, a CHANGELOG over the
 * tree-copied one); a link or a directory there — or a link where a directory goes — refuses
 * the copy, as the input's layout, naming it.
 *
 * @param source - The author's file, judged here
 * @param target - Where it goes: `relative` (forward slashes) under `root`, a directory of the marketplace tree the build made
 * @param sourceLabel - What a read refusal says the build was reading
 * @param targetLabel - What a write refusal says the build was writing
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for a file that may not ship
 */
export async function copyFileIntoMarketplace(
  source: ShippedInput,
  target: { readonly root: string; readonly relative: string },
  sourceLabel: string,
  targetLabel: string,
): Promise<void> {
  const from = shippedFile(source);
  await writingMarketplace(`write ${targetLabel}`, () =>
    copyRegularFile(from, target.root, target.relative, { side: 'source', reading: sourceLabel, existing: 'replace', writing: targetLabel }));
}

/**
 * Copy a directory tree into the marketplace tree: every file is proven
 * readable first (`proveTreeReadable`), then the copy is written by the same walk,
 * links kept as links. Both read the tree on its `side`.
 *
 * @param source - The directory the build reads, and the side of the run it is on
 * @param target - Where it goes: `relative` (forward slashes) under `root`, a directory of the
 *   marketplace tree the build made. The tree holds what earlier copies kept, links included, so
 *   every directory between the two must be a real one: a link or a file there refuses the copy as
 *   the input's layout, naming it — the copy is never made where a link points
 * @param sourceLabel - What the build reads, for a write refusal's message
 * @param targetLabel - What a write refusal says the build was writing
 */
export async function copyTreeIntoMarketplace(
  source: { readonly path: string; readonly side: FsSide },
  target: { readonly root: string; readonly relative: string },
  sourceLabel: string,
  targetLabel: string,
): Promise<void> {
  // Every file of it, links kept as links: a refusal names the entry the OS refused.
  const walk = { links: 'preserve', side: source.side } as const;
  await proveTreeReadable(source.path, walk);
  await writingMarketplace(`copy ${sourceLabel} into ${targetLabel}`, () => copyTree(source.path, target.root, target.relative, { ...walk, onto: 'fresh' }));
}
