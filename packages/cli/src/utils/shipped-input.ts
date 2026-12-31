/** The CLI's one check of a file or folder it ships: a plugin's, a marketplace's, a published tree's. */

import { everywhere, issueLocation } from '@vibe-agent-toolkit/utils';
import { shippingFindings, type ShippingQuestion, type ShippingRefusal, shippingRefusalText, whetherEachShips, whetherShips } from '@vibe-agent-toolkit/utils/git';
import { pathPresent } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError } from './command-refusal.js';
import { type AbsentInput, readInputFile } from './project-root-policy.js';

/** One file or folder of the author's: `path` is absolute. */
export interface ShippedInput extends Omit<ShippingQuestion, 'gitTracker'> {
  readonly path: string;
}

/** Asks again for a file the system refused to look at, for its own refusal, which names the fault. */
function throwOfUnreadable({ path, projectRoot }: ShippedInput, { why }: ShippingRefusal): void {
  if (why === 'unreadable') pathPresent(path, { follow: projectRoot }, everywhere('source'), 'probe');
}

const lineOf = (path: string, text: string, projectRoot: string): string => `${issueLocation(path, projectRoot) || '.'} ${text}`;

/**
 * The file or folder to read for an input: the one its links lead to. One that is not there is given back, and its
 * reader says so.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for one that may not ship
 */
export function shippedFile(input: ShippedInput): string {
  const answer = whetherShips(input.path, input);
  if ('from' in answer) return answer.from;
  throwOfUnreadable(input, answer);
  throw new CommandRefusalError('INPUT_UNREADABLE', lineOf(input.path, shippingRefusalText(answer, input.projectRoot), input.projectRoot));
}

/**
 * The text of an input that ships, in any encoding.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for one that may not ship, or `absent` for one that is not there
 */
export function readShippedInput(input: ShippedInput, absent: AbsentInput): string {
  return readInputFile(shippedFile(input), absent);
}

/**
 * Why each of these may not ship, by its path, for those that may not (see `shippingFindings` for what is said once of many
 * files a folder holds). One question of git for each way they are named.
 */
export function shippingRefusals(inputs: readonly ShippedInput[]): Map<string, string> {
  const lines = new Map<string, string>();
  for (const alike of Map.groupBy(inputs, ({ projectRoot, namedBy }) => `${namedBy} ${projectRoot}`).values()) {
    const [first] = alike;
    if (first === undefined) continue;
    const answers = whetherEachShips(alike.map(({ path }) => path), first);
    const refused = alike.flatMap((input, at) => {
      const answer = answers[at];
      if (answer === undefined || 'from' in answer) return [];
      throwOfUnreadable(input, answer);
      return [{ path: input.path, refusal: answer }];
    });
    for (const { path, text } of shippingFindings(refused, first.projectRoot)) if (!lines.has(path)) lines.set(path, lineOf(path, text, first.projectRoot));
  }
  return lines;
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
