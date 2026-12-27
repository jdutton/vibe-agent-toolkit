/**
 * I0 over the `data` instance's defects: one file per byte-determined refusal (`DATA_DEFECTS`: NUL,
 * malformed and lone-surrogate JSON, the YAML refusals, and a file one past each cap), planted
 * together in the clean data corpus and run once. Each is exactly one DATA_FILE_NO_ROWS finding with
 * the same path, state and code in every arm (store-off, cold, warm, half the blob tier evicted),
 * under `vat resources check` and `vat resources query`, and costs no other file its rows.
 */

import { describe, it } from 'vitest';

import { sharedSeed, treeSeedSuite } from '../helpers/cache-differential.js';
import { DATA_DEFECTS, DATA_TREE, dataDefectsSeed, expectDefectReported } from '../helpers/data-rows.js';

describe('defective data files, each beside every other file\'s rows', () => {
  const recorded = sharedSeed(treeSeedSuite(DATA_TREE, import.meta.url), dataDefectsSeed());

  it('answers alike in every arm, and costs no healthy file its rows', recorded.expectWhole);

  for (const defect of DATA_DEFECTS) {
    it([`${defect.name}: is its own one finding alike in every arm`, ...(defect.shows === undefined ? [] : [defect.shows])].join(', '), () => {
      expectDefectReported(recorded.runs(), defect);
    });
  }
});
