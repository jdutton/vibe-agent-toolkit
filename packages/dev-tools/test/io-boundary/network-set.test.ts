/** The names the network ban covers. */

import { describe, expect, it } from 'vitest';

import { classifyModule, IO_SET } from '../../src/io-boundary/io-set.cjs';
import { NETWORK } from '../../src/io-boundary/network-set.cjs';

describe('the network names', () => {
  // The ban's tests run over this set, so a name dropped from it is seen here and nowhere else.
  it('are these', () => {
    expect(NETWORK).toEqual({
      builtins: ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'],
      packages: ['proxy-agent', 'undici'],
      globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
    });
  });

  it('are I/O to the boundary scan too, or a package it has not classified, which it refuses', () => {
    expect(NETWORK.builtins.filter((name) => classifyModule(`node:${name}`).rule !== 'io')).toEqual([]);
    expect(NETWORK.globals.filter((name) => !IO_SET.globals.includes(name))).toEqual([]);
    expect(NETWORK.packages.filter((name) => !['io', undefined].includes(classifyModule(name).rule as string | undefined))).toEqual([]);
  });
});
