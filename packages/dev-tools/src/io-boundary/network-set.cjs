/**
 * What reaches the network directly: the network part of the I/O set.
 *
 * CommonJS so `eslint.config.js` can import it with nothing built. `io-set.cjs` takes its built-ins and
 * globals from here, so the lint ban and the boundary scan refuse the same names.
 */

'use strict';

const NETWORK = {
  builtins: ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'],
  packages: ['proxy-agent', 'undici'],
  globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
};

module.exports = { NETWORK };
