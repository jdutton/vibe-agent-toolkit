/** Asks maps of a Markdown file what they are given, on the test's own thread. */

import type { ReadScript } from '../../src/modules/closed-typescript.js';
import { mapFile, type MapOutcome } from '../../src/modules/map-file.js';
import type { ParseLimits } from '../../src/parse-limits.js';

import { dataAnswering, jobsHere, loadedAs } from './map-modules.js';

interface Given {
  readonly limits?: Partial<ParseLimits>;
  /** What opens the TypeScript a fence is read by. */
  readonly open?: () => ReadScript;
  readonly keepPrinted?: boolean;
}
/** What each map says, whose `bodies` answer in turn for one `file`. */
export async function answered(bodies: readonly string[], text: string, { limits, open, keepPrinted = false }: Given = {}): Promise<readonly MapOutcome[]> {
  const maps = await Promise.all(bodies.map((body) => loadedAs('markdown', dataAnswering(body, ['markdown']))));
  return mapFile(jobsHere(undefined, undefined, limits, open), maps, { kind: 'markdown', text, byteLength: Buffer.byteLength(text) }, { keepPrinted });
}
export function saidBy(outcome: MapOutcome | undefined): unknown {
  if (outcome?.state !== 'facts') throw new Error(JSON.stringify(outcome));
  return JSON.parse(String(outcome.rows['answers']?.[0]?.['value']));
}
/** What `body` answers, of any length: a number a character, for a map may return only so much of a file's text. */
export async function said(body: string, text: string): Promise<unknown> {
  const map = await loadedAs('markdown', `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['markdown'] }, tables: { codes: { code: { type: 'integer' } } }, map: (file) => ({ codes: JSON.stringify(${body}).split('').map((each) => ({ code: each.charCodeAt(0) })) }) });`);
  const [outcome] = await mapFile(jobsHere(), [map], { kind: 'markdown', text, byteLength: Buffer.byteLength(text) }, { keepPrinted: false });
  if (outcome?.state !== 'facts') throw new Error(JSON.stringify(outcome));
  return JSON.parse((outcome.rows['codes'] ?? []).map(({ code }) => String.fromCodePoint(Number(code))).join(''));
}
