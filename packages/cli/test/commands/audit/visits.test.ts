import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { Visits } from '../../../src/commands/audit/visits.js';

const LINKS = symlinkCapability();
const scratch = tempDirTracker('audit-visits-');
afterEach(() => {
  scratch.cleanupAll();
});

/** A tree with the directory `a`, and `b` that links to it. */
function linked(): { root: string; a: string; b: string } {
  const root = scratch.create();
  plantFiles(root, { 'a/x.txt': 'x' });
  const [a, b] = [safePath.join(root, 'a'), safePath.join(root, 'b')];
  if (LINKS !== null) createSymlink(LINKS, a, b, 'dir');
  return { root, a, b };
}

describe.skipIf(LINKS === null)('the plugins that the marketplaces of a run lead to', () => {
  it('are met once each, by where they are', () => {
    const { root, a, b } = linked();
    const visits = new Visits(root, false);
    expect([a, b, a].map((directory) => visits.isFirst(directory))).toEqual([true, false, false]);
  });

  it('are met once under each spelling, where --exclude may leave one of them out', () => {
    const { root, a, b } = linked();
    const visits = new Visits(root, true);
    expect([a, b, a, b].map((directory) => visits.isFirst(directory))).toEqual([true, true, false, false]);
  });

  it.each([true, false])('are not met again while their own plugins are audited, by any spelling (%s)', async (bySpelling) => {
    const { root, a, b } = linked();
    const visits = new Visits(root, bySpelling);
    await visits.within(a, async () => {
      expect([a, b].map((directory) => visits.isFirst(directory))).toEqual([false, false]);
    });
    expect(visits.isFirst(a)).toBe(false);
  });
});
