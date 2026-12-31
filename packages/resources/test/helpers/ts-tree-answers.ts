/** Asks maps of a TypeScript file about the tree they are given. */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type { ReadScript } from '../../src/modules/closed-typescript.js';
import { mapFile, type MapOutcome } from '../../src/modules/map-file.js';
import type { ParseLimits } from '../../src/parse-limits.js';

import { dataAnswering, jobsHere, loadedAs } from './map-modules.js';

export const KINDS: readonly TsKind[] = ['ts', 'tsx', 'dts', 'js'];

/** What each map says, whose `bodies` answer in turn for one `file`. */
export async function answered(bodies: readonly string[], text: string, kind: TsKind = 'ts', limits: Partial<ParseLimits> = {}, read?: () => ReadScript): Promise<readonly MapOutcome[]> {
  const maps = await Promise.all(bodies.map((body) => loadedAs(kind, dataAnswering(body, KINDS))));
  return mapFile(jobsHere(undefined, undefined, limits, read), maps, { kind, text, byteLength: Buffer.byteLength(text) }, { keepPrinted: true });
}
