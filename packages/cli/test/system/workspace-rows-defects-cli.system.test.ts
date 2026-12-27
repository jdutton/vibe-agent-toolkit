/**
 * Two workspace defects through the CLI, store off and warm: the refusal and the condition a
 * defect can end in, each beside the broken file's `DATA_FILE_NO_ROWS`, as `vat resources check`
 * publishes them and as `vat resources query` answers every other relation:
 *
 * - `rootNoRows`: the root refuses, so both workspace checks break naming the file;
 * - `memberNoRows`: no refusal; the member's row is kept, with its conditions.
 *
 * Every defect, in every arm, is `workspace-rows-defects`, which asks the same lane in
 * process. The dump leaves the workspace family out: a statement naming a refused relation refuses
 * whole.
 */

import { describe, expect, it } from 'vitest';

import { seedRunner, treeSeedSuite } from '../helpers/cache-differential.js';
import { NON_WORKSPACE_QUERY, WORKSPACE_DEFECT_TREE, workspaceDefectSeedNamed } from '../helpers/workspace-rows.js';

describe('a workspace defect through the CLI', () => {
  const run = seedRunner(treeSeedSuite(WORKSPACE_DEFECT_TREE, import.meta.url, { query: NON_WORKSPACE_QUERY }));
  for (const name of ['rootNoRows', 'memberNoRows']) {
    const seed = workspaceDefectSeedNamed(name);
    it(name, async () => expect(await run(seed)).toEqual(seed.arms));
  }
});
