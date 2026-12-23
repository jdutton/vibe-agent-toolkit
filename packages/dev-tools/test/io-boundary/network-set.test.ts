/** The names a use of which is told to go through `fetch` of `utils/net`. */

import { describe, expect, it } from 'vitest';

import { classifyModule, IO_SET, NETWORK } from '../../src/io-boundary/io-set.cjs';

describe('the network names', () => {
  // `network-ban.integration.test.ts` runs over this set, so a name dropped from it is seen here and nowhere else.
  it('are these', () => {
    expect(NETWORK).toEqual({
      builtins: ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'],
      packages: ['proxy-agent', 'undici'],
      globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
    });
  });

  it('are I/O to the boundary scan too', () => {
    expect(NETWORK.builtins.filter((name) => classifyModule(`node:${name}`).rule !== 'io')).toEqual([]);
    expect(NETWORK.globals.filter((name) => !IO_SET.globals.includes(name))).toEqual([]);
    expect(NETWORK.packages.filter((name) => classifyModule(name).rule !== 'io')).toEqual([]);
  });
});
