import { defineConfig } from 'vitest/config';

import { createSystemTestConfig } from '../../vitest.shared.js';

export default defineConfig({
  // One file at a time. Two of the files here prove something over the whole repository (a cold
  // `vat resources check` and a lint of every script; every demanded TypeScript program built), and
  // side by side on the CI runner that pair took 217 to 222 s, against 31 to 43 s and 42 to 57 s
  // for the two run one at a time. The third runs four small commands and is quick either way.
  // `turbo-test-concurrency.test.ts` pins this as the one exception.
  test: createSystemTestConfig({ maxWorkers: 1 }),
});
