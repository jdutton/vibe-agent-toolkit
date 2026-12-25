import { it } from 'vitest';

import { testsOf } from '../helpers/audit-matrix-suite.js';

for (const { name, run } of testsOf(14)) it(name, run);
