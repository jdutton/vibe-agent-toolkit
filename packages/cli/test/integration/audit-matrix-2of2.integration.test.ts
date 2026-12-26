import { it } from 'vitest';

import { testsOf } from '../helpers/audit-matrix-suite.js';

for (const { name, skip, run } of testsOf(2)) it(name, { skip }, run);
