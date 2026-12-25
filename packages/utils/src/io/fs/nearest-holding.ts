/**
 * The memoized walk up to the nearest directory holding an entry: what `gitFindRoot` and the config
 * phase of `findProjectRoot` both are.
 */

import { dirname } from 'node:path';

import { fsFaultOf, LINK_CHAIN_REFUSED_CODE } from '../../errors/errno-table.js';
import { safePath } from '../../path-core.js';
import type { IoPurpose } from '../place/purposes.js';

import { entryPresentIn } from './path-present.js';

/**
 * Per directory a walk climbed: the nearest directory, from it up, that holds one entry; `null` for
 * none. An answer is true of the directory it is stored on, wherever the walk that wrote it began,
 * so walks share it. `null` is stored too: "none from here up" is the answer that costs a climb to
 * the filesystem root. One map per entry name: "no config from here up" says nothing about a `.git`.
 */
export type NearestHolder = Map<string, string | null>;

function holdsEntry(dir: string, name: string, purpose: IoPurpose, refusedLink: 'holds' | 'throws'): boolean {
  try {
    return entryPresentIn(dir, name, purpose);
  } catch (error) {
    if (refusedLink === 'holds' && fsFaultOf(error)?.errno === LINK_CHAIN_REFUSED_CODE) return true;
    throw error;
  }
}

/**
 * The nearest directory from `startDir` up, the filesystem root included, that holds `name`, or
 * `null`. It stops at the first directory `known` answers for, and records its answer on every
 * directory it climbed: none of those holds `name` except the last, so the answer is each one's own.
 *
 * @param name - The entry to look for
 * @param purpose - Why the climb may read outside the root (`entryPresentIn`)
 * @param startDir - Directory to start from
 * @param known - The memo of this `name`
 * @param refusedLink - What an entry is whose link chain VAT will not follow: `throws` its refusal, or `holds`, for a
 *   caller whose reader of the entry refuses it by name. The kernel is asked to follow nothing either way.
 */
export function nearestHolding(name: string, purpose: IoPurpose, startDir: string, known: NearestHolder, refusedLink: 'holds' | 'throws'): string | null {
  const climbed: string[] = [];
  let current = safePath.resolve(startDir);
  let answer = known.get(current);
  while (answer === undefined) {
    climbed.push(current);
    const parent = dirname(current);
    if (holdsEntry(current, name, purpose, refusedLink)) answer = current;
    else if (parent === current) answer = null;
    else {
      current = parent;
      answer = known.get(current);
    }
  }
  for (const dir of climbed) known.set(dir, answer);
  return answer;
}
