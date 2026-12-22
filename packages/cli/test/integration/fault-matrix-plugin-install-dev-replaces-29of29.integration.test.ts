/**
 * Fault matrix: `vat claude plugin install`, dev/replaces — shard 29 of 29 (the injections with `shardOf(id, 29) === 28`).
 * The cases and the shard table are `fault-matrix/cases/install-family.ts`; the runner is `fault-matrix/matrix.ts`.
 */
import { it } from 'vitest';

import { INSTALL_FAMILY_SHARDS } from '../fault-matrix/cases/install-family.js';
import { planMatrixShard } from '../fault-matrix/matrix.js';

const tests = await planMatrixShard(INSTALL_FAMILY_SHARDS['plugin/install/dev/replaces'], 28);
for (const { name, run } of tests) it(name, run);
