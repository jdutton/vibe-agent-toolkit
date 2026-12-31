/** The CLI's one check of a file or folder it ships by name: a plugin's, a marketplace's, a published tree's. */

import { everywhere, issueLocation } from '@vibe-agent-toolkit/utils';
import { shippingRefusalText, whetherShips } from '@vibe-agent-toolkit/utils/git';
import { pathPresent } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError } from './command-refusal.js';

/** The file to read for one the config names, or a build looks for by name; or `refused`, why it may not ship. */
function judge(path: string, projectRoot: string): { readonly from: string } | { readonly refused: string } {
  const answer = whetherShips(path, { projectRoot, namedBy: { spelled: path } });
  if ('from' in answer) return answer;
  // Asked again for the system's own refusal, which names the fault.
  if (answer.why === 'unreadable') pathPresent(path, { follow: projectRoot }, everywhere('source'), 'probe');
  return { refused: `${issueLocation(path, projectRoot) || '.'} ${shippingRefusalText(answer, projectRoot)}` };
}

/**
 * The file or folder to read for one that ships by the name `path`: the one its links lead to. One that is not there is
 * given back, and its reader says so.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` for one that may not ship
 */
export function shippedFile(path: string, projectRoot: string): string {
  const judged = judge(path, projectRoot);
  if ('from' in judged) return judged.from;
  throw new CommandRefusalError('INPUT_UNREADABLE', judged.refused);
}

/**
 * Refuse a run that would ship any file or folder of these which may not, all of them named at once.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE`
 */
export function assertAllMayShip(paths: Iterable<string>, projectRoot: string): void {
  const refused = [...new Set(paths)].flatMap((path) => {
    const judged = judge(path, projectRoot);
    return 'refused' in judged ? [judged.refused] : [];
  });
  if (refused.length > 0) throw new CommandRefusalError('INPUT_UNREADABLE', refused.join('\n'));
}
