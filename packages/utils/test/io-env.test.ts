/**
 * The environment-variable names `@vibe-agent-toolkit/utils/io` declares, by constant. External
 * processes and users set these names (the built `vat`, the lab's spawned arms, CI), so a constant's
 * VALUE is a published contract the constant itself cannot pin: a test that imports the constant and
 * sets it would follow a rename and still pass.
 */

import { describe, expect, it } from 'vitest';

import * as io from '../src/io.js';

const ENV_NAMES: Readonly<Record<string, string>> = {
  CACHE_ENV: 'VAT_CACHE',
  EXTENT_SOURCE_ENV: 'VAT_EXTENT_SOURCE',
  GIT_SPAWNS_ENV: 'VAT_GIT_SPAWNS',
  INVENTORY_CRAWL_ENV: 'VAT_INVENTORY_CRAWL',
  PARSE_TIMING_SPLIT_ENV: 'VAT_PARSE_TIMING_SPLIT',
  PROJECTION_STORE_ENV: 'VAT_PROJECTION_STORE',
  REDUCE_OUTCOMES_ENV: 'VAT_REDUCE_OUTCOMES',
  TEST_EVICT_REDUCE_BEFORE_COPY_ENV: 'VAT_TEST_EVICT_REDUCE_BEFORE_COPY',
  TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV: 'VAT_TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ',
  TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV: 'VAT_TEST_EVICT_ROW_SET_BEFORE_VALUES',
  TEST_EVICT_ROW_SET_ENV: 'VAT_TEST_EVICT_ROW_SET',
  TEST_FAIL_REDUCE_WRITE_ENV: 'VAT_TEST_FAIL_REDUCE_WRITE',
  TEST_TREE_HASH_FILE_ENV: 'VAT_TEST_TREE_HASH_FILE',
  TEST_USER_STATE_UNDER: 'VAT_TEST_USER_STATE_UNDER',
  VALIDATE_DEBUG_FACTS_ENV: 'VAT_VALIDATE_DEBUG_FACTS',
  VAT_CACHE_DIR_ENV: 'VAT_CACHE_DIR',
  WORK_COUNTERS_ENV: 'VAT_WORK_COUNTERS',
};

describe('the env-name constants of ./io', () => {
  it('pins every constant to the name that outside processes set, both ways', () => {
    const actual = Object.fromEntries(
      Object.entries(io).filter(([, value]) => typeof value === 'string' && /^VAT_[A-Z0-9_]+$/u.test(value)),
    );
    expect(Object.keys(ENV_NAMES).length).toBeGreaterThan(0);
    expect(actual).toEqual(ENV_NAMES);
  });
});
