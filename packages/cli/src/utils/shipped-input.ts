/** The CLI's one check of a file or folder it ships: a plugin's, a marketplace's, a published tree's. */

import { everywhere, issueLocation } from '@vibe-agent-toolkit/utils';
import { type ShippingAnswer, shippingRefusalText, type ShippingQuestion, whetherEachShips, whetherShips } from '@vibe-agent-toolkit/utils/git';
import { pathPresent } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError } from './command-refusal.js';
import { type AbsentInput, readInputFile } from './project-root-policy.js';

/** One file or folder of the author's: `path` is absolute. */
export interface ShippedInput extends Omit<ShippingQuestion, 'gitTracker'> {
  readonly path: string;
}

/** Why an input may not ship, in one line, or undefined for one that may. */
function refusalLine({ path, projectRoot }: ShippedInput, answer: ShippingAnswer): string | undefined {
  if ('from' in answer) return undefined;
  // Asked again for the system's own refusal, which names the fault.
  if (answer.why === 'unreadable') pathPresent(path, { follow: projectRoot }, everywhere('source'), 'probe');
  return `${issueLocation(path, projectRoot) || '.'} ${shippingRefusalText(answer, projectRoot)}`;
}

/**
 * The file or folder to read for an input: the one its links lead to. One that is not there is given back, and its
 * reader says so.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for one that may not ship
 */
export function shippedFile(input: ShippedInput): string {
  const answer = whetherShips(input.path, input);
  if ('from' in answer) return answer.from;
  throw new CommandRefusalError('INPUT_UNREADABLE', refusalLine(input, answer) ?? input.path);
}

/**
 * The text of an input that ships, in any encoding.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for one that may not ship, or `absent` for one that is not there
 */
export function readShippedInput(input: ShippedInput, absent: AbsentInput): string {
  return readInputFile(shippedFile(input), absent);
}

/** Why each of these may not ship, by its path, for those that may not. One question of git for each way they are named. */
export function shippingRefusals(inputs: readonly ShippedInput[]): Map<string, string> {
  const refused = new Map<string, string>();
  for (const alike of Map.groupBy(inputs, ({ projectRoot, namedBy }) => `${namedBy} ${projectRoot}`).values()) {
    const [first] = alike;
    if (first === undefined) continue;
    const answers = whetherEachShips(alike.map(({ path }) => path), first);
    for (const [index, input] of alike.entries()) {
      const answer = answers[index];
      const line = answer && refusalLine(input, answer);
      if (line !== undefined && !refused.has(input.path)) refused.set(input.path, line);
    }
  }
  return refused;
}

/**
 * Refuse a run for every reason at once.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE`, unless there is no reason
 */
export function refuseForAll(reasons: Iterable<string>): void {
  const all = [...reasons];
  if (all.length > 0) throw new CommandRefusalError('INPUT_UNREADABLE', all.join('\n'));
}
