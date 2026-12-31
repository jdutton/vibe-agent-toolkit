/** The modules this process has compiled, so that a test which runs one check after another compiles each once. */

import { deepFreeze } from '@vibe-agent-toolkit/utils';

import type { ParseLimits } from '../parse-limits.js';
import { digestOf } from '../projection/map-declaration-subject.js';

import type { ModuleJob, ModuleJobAnswer } from './jobs.js';
import type { CompileAnswer, CompiledModule } from './program.js';

/** Answers `job` from what is held, or else by `run`. */
type Held = <Job extends ModuleJob>(job: Job, limits: ParseLimits, run: () => Promise<ModuleJobAnswer<Job>>) => Promise<ModuleJobAnswer<Job>>;

/** Bytes beside the characters, each more than was measured: about 600 for an entry, and up to 110 for one line of a list. */
const AROUND_ENTRY = 1024;
const AROUND_NAME = 128;

/** No fewer bytes than `compiled` takes, its lists of names included: a module that only passes names on has hardly any code. */
function sizeOf(compiled: CompiledModule): number {
  const { specifiers, imports, exports, stars } = compiled;
  const names = imports.reduce((count, { names: asked }) => count + 1 + asked.length, specifiers.length + exports.length + stars.length);
  // A string takes two bytes for each character once one of them needs two.
  return 2 * JSON.stringify(compiled).length + AROUND_NAME * names + AROUND_ENTRY;
}

/**
 * Compiled text is never stale: it is held by a digest of the module's own text, which is read from the disk for every
 * load, so an edited module is another entry. What it imports is not in its compiled text but is linked to it afresh, each
 * import by its own digest. Only the text is held. Nothing a module has made as it ran is, so no run sees another's state.
 *
 * @param most - The bytes they may take together, by {@link sizeOf}
 */
export function heldCompiled(most: number): { readonly held: Held; readonly size: () => number } {
  // In the order of their last use, each measured once.
  const answers = new Map<string, { readonly answer: CompileAnswer; readonly bytes: number }>();
  let size = 0;

  const keep = (key: string, answer: Extract<CompileAnswer, { ok: true }>): void => {
    const last = answers.get(key);
    const bytes = last?.bytes ?? sizeOf(answer.compiled);
    if (bytes > most) return;
    answers.delete(key);
    answers.set(key, { answer, bytes });
    size += last === undefined ? bytes : 0;
    for (const [oldest, { bytes: freed }] of answers) {
      if (size <= most) break;
      answers.delete(oldest);
      size -= freed;
    }
  };

  const held: Held = async <Job extends ModuleJob>(job: Job, limits: ParseLimits, run: () => Promise<ModuleJobAnswer<Job>>) => {
    if (job.task !== 'compile') return run();
    // The limits too, so that whether they stop a module never depends on what ran before.
    const key = digestOf([job.path, job.content, limits]);
    const answer = answers.get(key)?.answer ?? deepFreeze(await run() as CompileAnswer);
    if (answer.ok) keep(key, answer);
    return answer as ModuleJobAnswer<Job>;
  };
  return { held, size: () => size };
}

/** An adopter's modules come to far less than this. It is for a process that never ends. */
const MOST_HELD = 32 * 1024 * 1024;

export const { held: compiledOnce } = heldCompiled(MOST_HELD);
