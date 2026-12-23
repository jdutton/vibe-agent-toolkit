/**
 * The environment-variable names `@vibe-agent-toolkit/utils/io` declares, by constant. External
 * processes and users set these names (the built `vat`, the lab's spawned arms, CI), so a constant's
 * VALUE is a published contract the constant itself cannot pin: a test that imports the constant and
 * sets it would follow a rename and still pass.
 */

import { afterEach, describe, expect, it } from 'vitest';

import * as envModule from '../src/io/env.js';
import * as io from '../src/io.js';

const ENV_NAMES: Readonly<Record<string, string>> = {
  CACHE_ENV: 'VAT_CACHE',
  EXTENT_SOURCE_ENV: 'VAT_EXTENT_SOURCE',
  GIT_SPAWNS_ENV: 'VAT_GIT_SPAWNS',
  INVENTORY_CRAWL_ENV: 'VAT_INVENTORY_CRAWL',
  IO_TIMING_ENV: 'VAT_IO_TIMING',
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

/** Code-unit order, the order `ENV_NAMES` is declared in. */
function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Sets or deletes one variable for a test; returns the restorer. */
function overrideEnv(name: string, value: string | undefined): () => void {
  const had = Object.hasOwn(process.env, name);
  const prior = process.env[name];
  const put = (next: string | undefined): void => {
    if (next === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = next;
  };
  put(value);
  return () => put(had ? prior : undefined);
}

/** Pretends to run on `platform` with only SYSTEMROOT set; returns the restorers to run after. */
function asPlatformWithUpperSystemRoot(platform: NodeJS.Platform): Array<() => void> {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  const restorers = [
    overrideEnv('SystemRoot', undefined),
    overrideEnv('SYSTEMROOT', 'C:/Windows'),
    () => Object.defineProperty(process, 'platform', realPlatform),
  ];
  Object.defineProperty(process, 'platform', { value: platform });
  return restorers;
}

describe('io/env', () => {
  const restorers: Array<() => void> = [];
  afterEach(() => {
    for (const restore of restorers.splice(0).reverse()) restore();
  });

  it('names every env-name constant in ENV_NAMES', () => {
    const constants = Object.entries(envModule)
      .filter(([key]) => key.endsWith('_ENV') || key === 'TEST_USER_STATE_UNDER')
      .map(([, value]) => value);
    expect(constants.length).toBeGreaterThan(0);
    const names: readonly string[] = envModule.ENV_NAMES;
    for (const value of constants) expect(names).toContain(value);
  });

  it('declares ENV_NAMES unique and sorted', () => {
    const names: readonly string[] = envModule.ENV_NAMES;
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort(byCodeUnit));
  });

  it('round-trips setEnv through readEnv', () => {
    restorers.push(overrideEnv('VAT_CONTEXT_PATH', undefined));
    expect(envModule.readEnv('VAT_CONTEXT_PATH')).toBeUndefined();
    envModule.setEnv('VAT_CONTEXT_PATH', '/tmp/io-env-round-trip');
    expect(envModule.readEnv('VAT_CONTEXT_PATH')).toBe('/tmp/io-env-round-trip');
    expect(process.env['VAT_CONTEXT_PATH']).toBe('/tmp/io-env-round-trip');
  });

  it('finds an npm config variable whatever its casing', () => {
    restorers.push(overrideEnv('npm_config_global', undefined), overrideEnv('NPM_CONFIG_GLOBAL', 'true'));
    expect(envModule.readOperatorEnv('npm_config_global', 'npmConfig')).toBe('true');
  });

  it('reads a link-auth token variable by its exact name', () => {
    restorers.push(overrideEnv('IO_ENV_TEST_TOKEN', 'secret'));
    expect(envModule.readOperatorEnv('IO_ENV_TEST_TOKEN', 'linkAuthToken')).toBe('secret');
    expect(envModule.readOperatorEnv('__proto__', 'linkAuthToken')).toBeUndefined();
    expect(envModule.readOperatorEnv('__proto__', 'npmConfig')).toBeUndefined();
  });

  it('reads a name in any casing on Windows', () => {
    restorers.push(...asPlatformWithUpperSystemRoot('win32'));
    expect(envModule.readEnv('SystemRoot')).toBe('C:/Windows');
  });

  // A Windows host's own process.env answers every casing, so SystemRoot and SYSTEMROOT are one
  // variable there and the exact-name half cannot be observed on it.
  it.skipIf(process.platform === 'win32')('reads a name by its exact casing elsewhere', () => {
    restorers.push(...asPlatformWithUpperSystemRoot('linux'));
    expect(envModule.readEnv('SystemRoot')).toBeUndefined();
  });

  it('returns envSnapshot as a copy the environment does not reach', () => {
    restorers.push(overrideEnv('VAT_CONTEXT_PATH', 'before'));
    const snapshot = envModule.envSnapshot();
    expect(snapshot).not.toBe(process.env);
    expect(snapshot['VAT_CONTEXT_PATH']).toBe('before');
    envModule.setEnv('VAT_CONTEXT_PATH', 'after');
    expect(snapshot['VAT_CONTEXT_PATH']).toBe('before');
    expect(Object.isFrozen(snapshot)).toBe(true);
  });

  it('hands over the live environment, where a later change is seen', () => {
    const environment = envModule.operatorEnvironment();
    restorers.push(overrideEnv('OPERATOR_CHOSE_THIS', 'set later'));
    expect(environment['OPERATOR_CHOSE_THIS']).toBe('set later');
  });

  it.skipIf(process.platform !== 'win32')('finds a name in any casing on Windows, which a copy does not', () => {
    restorers.push(overrideEnv('Operator_Chose_This', 'found'));
    expect(envModule.operatorEnvironment()['OPERATOR_CHOSE_THIS']).toBe('found');
    expect(envModule.envSnapshot()['OPERATOR_CHOSE_THIS']).toBeUndefined();
  });
});
