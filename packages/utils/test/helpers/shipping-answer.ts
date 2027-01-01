/** What the judge of what may ship answers, in one word. */

import type { GitTracker } from '../../src/io/git/git-tracker.js';
import { type ShippingQuestion, type ShippingRefusal, whetherShips } from '../../src/io/git/may-ship.js';

export const SHIPS = 'ships';
export type Answer = ShippingRefusal['why'] | typeof SHIPS;

export type Namer = ShippingQuestion['namedBy'];

/** The one word for what `path` answers. */
export function answerOf(path: string, projectRoot: string, namer: Namer = 'document', gitTracker?: GitTracker): Answer {
  const answer = whetherShips(path, { projectRoot, namedBy: namer, gitTracker });
  return 'why' in answer ? answer.why : SHIPS;
}
