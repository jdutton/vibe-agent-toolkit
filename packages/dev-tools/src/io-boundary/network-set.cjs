/**
 * What reaches the network directly, and which files still may: the network part of the I/O set.
 *
 * CommonJS so `eslint.config.js` can import it with nothing built. `io-set.ts` takes its built-ins and
 * globals from here, so the lint ban and the boundary scan refuse the same names.
 */

'use strict';

const NETWORK = {
  builtins: ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'],
  packages: ['proxy-agent', 'undici'],
  globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
};

/** The entries inside the one `parseTemporary(...)` call of `temporary-entries.generated.ts`. */
const ENTRIES = /parseTemporary\(`([^`]*)`\)/;
const ENTRY_LINE = /^ {2}(builtin|package|global) (?:node:)?([^#\s]+)/;
const NAMES_BY_KIND = { builtin: NETWORK.builtins, package: NETWORK.packages, global: NETWORK.globals };

function networkExemptions(text) {
  const entries = ENTRIES.exec(text)?.[1];
  if (entries === undefined) throw new Error('network-set: no parseTemporary(`...`) call to read the temporary entries from; if the list is deleted, delete the exemptions in eslint.config.js too');
  const byFile = new Map();
  let file = '';
  for (const line of entries.split(/\r?\n/)) {
    if (/^\S/.test(line)) file = line;
    const [, kind, name] = ENTRY_LINE.exec(line) ?? [];
    if (kind !== undefined && NAMES_BY_KIND[kind].includes(name)) byFile.set(file, new Set([...(byFile.get(file) ?? []), name]));
  }
  return [...byFile].map(([each, names]) => ({ file: each, names: [...names] }));
}

module.exports = { NETWORK, networkExemptions };
