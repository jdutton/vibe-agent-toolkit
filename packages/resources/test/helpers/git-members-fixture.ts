/** Git members for a test whose subject is that a run HAS members, not what they hold. */

import type { GitMembers } from '@vibe-agent-toolkit/utils/git';

/**
 * Members holding no file: nothing is ever keyed by an object id, and asking for a size or for
 * bytes is a failure of the test.
 *
 * @param repositoryRoot - The root the members say they are of
 * @returns The members
 */
export function gitMembersOfNoFile(repositoryRoot: string): GitMembers {
  return {
    repositoryRoot,
    memberAt: () => undefined,
    paths: () => [],
    sizeOf: () => Promise.reject(new Error('no member is sized')),
    bytesOf: () => Promise.reject(new Error('no member is read')),
  };
}
