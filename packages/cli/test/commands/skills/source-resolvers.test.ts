import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { refuseSyncFs } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { readSourceDir } from '../../../src/commands/skills/source-resolvers.js';
import { refusalCodeOf } from '../../../src/utils/command-refusal.js';
import { thrownBy } from '../../helpers/refusal-doubles.js';
import { useScratchTmpdir } from '../../helpers/scratch-tmpdir.js';

const scratch = useScratchTmpdir('vat-source-dir-');

describe('readSourceDir', () => {
  // An empty answer would install, or list, a source as if it held no skill.
  it.each([['source', 'INPUT_UNREADABLE'], ['environment', 'RUN_INCOMPLETE']] as const)('refuses a %s directory the OS will not list as %s', (side, refusal) => {
    const dir = safePath.join(scratch(), 'skills');
    mkdirSyncReal(safePath.join(dir, 'one'), { recursive: true });
    expect(readSourceDir(dir, side).map(({ name }) => name)).toEqual(['one']);
    const restore = refuseSyncFs('readdirSync', dir, 'EACCES');
    try {
      expect(refusalCodeOf(thrownBy(() => readSourceDir(dir, side)))).toBe(refusal);
    } finally {
      restore();
    }
  });
});
