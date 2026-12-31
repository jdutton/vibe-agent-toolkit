/** Which failed promises are a module's to answer for, and which end the thread. */

import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import { LateFailures } from '../src/modules/late-failures.js';

const ofAContext = vm.runInNewContext('Promise.resolve()') as object;

describe('a promise that failed with nobody waiting', () => {
  it("of a module's context is kept, with whose it is, for the next to ask, once", async () => {
    const failures = new LateFailures();
    failures.keep('its reason', ofAContext);
    expect(await failures.next()).toStrictEqual([{ reason: 'its reason', of: Object.getPrototypeOf(ofAContext) as object }]);
    expect(await failures.next()).toStrictEqual([]);
  });

  it("of VAT's own ends the thread, as it does with no listener", async () => {
    const failures = new LateFailures();
    const reason = new Error('a fault of VAT');
    expect(() => { failures.keep(reason, Promise.resolve()); }).toThrow(reason);
    expect(await failures.next()).toStrictEqual([]);
  });
});
