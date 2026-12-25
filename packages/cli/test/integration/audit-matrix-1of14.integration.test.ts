import { it } from 'vitest';

import { testsOf } from '../helpers/audit-matrix-suite.js';

for (const { name, run } of testsOf(1)) it(name, run);
