import { defineConfig } from 'vitest/config';

import { createUnitTestConfig } from '../../vitest.shared.js';

export default defineConfig({
  test: {
    ...createUnitTestConfig({
      coverageExclude: [
        '**/test-fixtures/**',
        // It runs as text compiled into another context, which coverage does not see.
        'src/modules/inside-context.ts',
      ],
    }),
  },
});
