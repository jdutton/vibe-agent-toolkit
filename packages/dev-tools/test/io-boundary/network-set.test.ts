/** The names the network ban covers, and the exemptions read off the temporary entries' source. */

import { describe, expect, it } from 'vitest';

import { classifyModule, IO_SET } from '../../src/io-boundary/io-set.js';
import { NETWORK, networkExemptions } from '../../src/io-boundary/network-set.cjs';

const listing = (entries: string): string => `import { parseTemporary } from './entries.js';\n\nexport const LIST = parseTemporary(\`\n${entries}\`);\n`;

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

describe('networkExemptions', () => {
  it('takes each network entry by its bare name, once, and no other entry', () => {
    const text = listing([
      'packages/a/src/a.ts',
      '  builtin node:fs#readFileSync',
      '  builtin node:https#*',
      '  builtin node:https#request',
      '  global fetch',
      '  process env:fetch',
      'packages/b/src/fetch.ts',
      '  global Bun',
      '  package glob',
      'packages/c/src/c.ts',
      '  package proxy-agent',
      '',
    ].join('\n'));
    const expected = [{ file: 'packages/a/src/a.ts', names: ['https', 'fetch'] }, { file: 'packages/c/src/c.ts', names: ['proxy-agent'] }];
    expect(networkExemptions(text)).toEqual(expected);
    expect(networkExemptions(text.replaceAll('\n', '\r\n'))).toEqual(expected);
  });

  it('exempts nothing when the entries are gone, and refuses a source it cannot read', () => {
    expect(networkExemptions(listing(''))).toEqual([]);
    expect(() => networkExemptions('export const LIST = {};')).toThrow('no parseTemporary');
  });
});
