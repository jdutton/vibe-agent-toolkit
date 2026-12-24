/**
 * No secret leaves a request that fails: a header's value, a login in the URL, a query and a proxy's
 * password are each a marker here, every way of failing is taken with all of them in play, and the
 * whole error (its stack, its cause, every property), the counters, the intents and the timing
 * report are searched for each. The messages Node and the proxy library write do hold them.
 */

import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ioTimer } from '../../src/io/place/io-timing.js';
import { fetch, NetError, type NetErrorCode, type NetReadRequest } from '../../src/net.js';
import { readIoIntent, readWorkCounters, resetWorkCounterState } from '../../src/work-counters.js';
import { CHECK, type Listening, LocalServers, READ, resolveNoNames, stubProxyEnv, type WriteRequest } from '../helpers/net-servers.js';

const HEADER = 'MARKheader';
const LOGIN = 'MARKlogin';
const QUERY = 'MARKquery';
const PROXY = 'MARKproxy';
const CONTENT = 'MARKcontent';
const BASIC = Buffer.from(`${LOGIN}:${LOGIN}`).toString('base64');
const SECRETS = [HEADER, LOGIN, QUERY, PROXY, CONTENT, BASIC, 'MARK'];

/** A bound that is meant to run out. */
const SOON_MS = 20;

const servers = new LocalServers();

const { maxRedirects: _reads, ...BOUNDS } = READ;
const WRITE: WriteRequest = { ...BOUNDS, method: 'POST', route: 'environment', content: new Uint8Array(Buffer.from(CONTENT.repeat(20_000))), headers: { Authorization: HEADER } };

/** What one way of failing asks, and the proxy it asks through. */
interface Attempt {
  readonly url: string;
  readonly request?: Partial<NetReadRequest> | WriteRequest;
  readonly proxy?: string;
  /** The server a connection must have reached for the failure to be the one meant. */
  readonly reaches?: Listening;
}

/** `scheme://at` with every secret a URL can hold. */
const secretUrl = (at: string, scheme = 'http'): string => `${scheme}://${LOGIN}:${LOGIN}@${at}/${QUERY}?key=${QUERY}#${QUERY}`;
const secretProxy = (at: string, scheme = 'http'): string => `${scheme}://${PROXY}:${PROXY}@${at}`;
/** An address, so nothing looks a name up on the way to the proxy. */
const TARGET = secretUrl('127.0.0.1:1', 'https');

const WAYS_TO_FAIL: Readonly<Record<string, { readonly code: NetErrorCode; readonly attempt: () => Promise<Attempt> }>> = {
  'a URL that does not parse': { code: 'NET_BAD_URL', attempt: async () => ({ url: secretUrl('[bad') }) },
  'a URL of another scheme': { code: 'NET_BAD_URL', attempt: async () => ({ url: secretUrl('a.invalid', 'ftp') }) },
  'a header HTTP cannot carry': {
    code: 'NET_FAILED',
    attempt: async () => ({ url: secretUrl('a.invalid'), request: { headers: { Authorization: `${HEADER}\n` } } }),
  },
  'a header name HTTP cannot carry': { code: 'NET_FAILED', attempt: async () => ({ url: secretUrl('a.invalid'), request: { headers: { [`${HEADER} x`]: 'v' } } }) },
  'a refused connection': { code: 'NET_FAILED', attempt: async () => ({ url: secretUrl(`127.0.0.1:${await servers.refusedPort()}`) }) },
  'an answer that is not HTTP': {
    code: 'NET_FAILED',
    attempt: async () => ({ url: secretUrl((await servers.raw((socket) => socket.end(`${HEADER}\r\n`))).at) }),
  },
  'a body cut short': {
    code: 'NET_FAILED',
    attempt: async () => ({
      url: secretUrl((await servers.raw((socket) => socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nx')))).at),
      request: { body: READ.body },
    }),
  },
  'a certificate nobody vouches for': { code: 'NET_TLS', attempt: async () => ({ url: secretUrl((await servers.https(() => undefined)).at, 'https') }) },
  'no answer': { code: 'NET_TIMEOUT', attempt: async () => ({ url: secretUrl((await servers.silent()).at), request: { responseTimeoutMs: SOON_MS } }) },
  'a body too large, past a login challenge': {
    code: 'NET_TOO_LARGE',
    attempt: async () => {
      const server = await servers.http((request, response) => {
        if (request.headers.authorization === undefined) response.writeHead(401, { 'www-authenticate': 'Basic' }).end();
        else response.end('x'.repeat(1001));
      });
      return { url: secretUrl(server.at), request: { headers: { 'X-Key': HEADER }, body: READ.body } };
    },
  },
  'an encoded body': {
    code: 'NET_ENCODED',
    attempt: async () => ({
      url: secretUrl((await servers.http((_request, response) => response.writeHead(200, { 'content-encoding': HEADER }).end('x'))).at),
      request: { body: READ.body },
    }),
  },
  'too many redirects': {
    code: 'NET_REDIRECT',
    attempt: async () => {
      const server = await servers.http((_request, response) => response.writeHead(302, { location: `/again?key=${QUERY}` }).end());
      return { url: secretUrl(server.at), request: { maxRedirects: 0 } };
    },
  },
  'a redirect to another scheme': {
    code: 'NET_REDIRECT',
    attempt: async () => ({ url: (await servers.http((_request, response) => response.writeHead(302, { location: secretUrl('a.invalid', 'ftp') }).end())).origin }),
  },
  'a write whose server leaves': {
    code: 'NET_FAILED',
    attempt: async () => ({ url: secretUrl((await servers.raw((socket) => socket.once('data', () => socket.destroy()))).at), request: WRITE }),
  },
  'a write answered with an answer that cannot be read': {
    code: 'NET_TOO_LARGE',
    attempt: async () => ({
      url: secretUrl((await servers.http((request, response) => request.resume().once('end', () => response.end(CONTENT.repeat(1000))))).at),
      request: WRITE,
    }),
  },
  'a write that declares its own length': {
    code: 'NET_FAILED',
    attempt: async () => ({ url: secretUrl('a.invalid'), request: { ...WRITE, headers: { 'Content-Length': HEADER } } }),
  },
  'a write whose proxy refuses': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: secretProxy((await servers.tunnel(403)).at), request: WRITE }) },
  'an abort with a reason': {
    code: 'NET_ABORTED',
    attempt: async () => {
      const stop = new AbortController();
      const server = await servers.raw((socket) => socket.once('data', () => stop.abort(new Error(HEADER))));
      return { url: secretUrl(server.at), request: { signal: stop.signal } };
    },
  },
  'a proxy setting that does not parse': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: `http://${PROXY}:${PROXY}/@proxy.invalid` }) },
  'a proxy setting of another scheme': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: secretProxy('proxy.invalid', 'gopher') }) },
  'a proxy whose password moves the host': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: `http://${PROXY}.invalid:80/${PROXY}@proxy.invalid` }) },
  'a proxy that is not there': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: secretProxy(`127.0.0.1:${await servers.refusedPort()}`) }) },
  'a proxy that refuses the tunnel': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: secretProxy((await servers.tunnel(403)).at) }) },
  'a proxy that answers the tunnel with noise': {
    code: 'NET_PROXY',
    attempt: async () => ({ url: TARGET, proxy: secretProxy((await servers.raw((socket) => socket.end(`${PROXY}\r\n\r\n`))).at) }),
  },
  'a proxy that hangs up': { code: 'NET_PROXY', attempt: async () => ({ url: TARGET, proxy: secretProxy((await servers.raw((socket) => socket.destroy())).at) }) },
  'a SOCKS proxy that refuses the login': {
    code: 'NET_PROXY',
    attempt: async () => {
      const reaches = await servers.raw((socket) => socket.once('data', () => socket.write(Buffer.from([5, 0xff]))));
      return { url: TARGET, proxy: secretProxy(reaches.at, 'socks5'), reaches };
    },
  },
  'a PAC file that cannot be fetched': {
    code: 'NET_PROXY',
    attempt: async () => ({ url: TARGET, proxy: `pac+http://${PROXY}:${PROXY}@127.0.0.1:${await servers.refusedPort()}/${PROXY}` }),
  },
};

beforeEach(() => {
  resolveNoNames();
  resetWorkCounterState();
  ioTimer.reset();
  ioTimer.start();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  ioTimer.reset();
  await servers.closeAll();
});

describe('a request that fails', () => {
  it.each(Object.keys(WAYS_TO_FAIL))('by %s shows no secret', async (way) => {
    const { code, attempt } = WAYS_TO_FAIL[way] as (typeof WAYS_TO_FAIL)[string];
    const { url, request, proxy, reaches } = await attempt();
    stubProxyEnv(proxy === undefined ? {} : { ALL_PROXY: proxy });
    // A purpose that is noted as one not expected to reach the network: the note is searched too.
    const failure: unknown = await fetch('vatState', url, { ...CHECK, headers: { Authorization: HEADER }, ...request }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NetError);
    expect(failure).toMatchObject({ code });
    if (reaches !== undefined) expect(reaches.connections()).toBe(1);
    expect((failure as NetError).cause).toBeUndefined();
    const shown = inspect([failure, readWorkCounters(), readIoIntent(), ioTimer.read()], { depth: Infinity, showHidden: true, maxStringLength: Infinity, maxArrayLength: Infinity });
    expect(SECRETS.filter((secret) => shown.includes(secret) || String((failure as NetError).stack).includes(secret))).toEqual([]);
  });

  it('is tried here with every code there is', () => {
    const every: Readonly<Record<NetErrorCode, true>> = {
      NET_ABORTED: true,
      NET_BAD_URL: true,
      NET_ENCODED: true,
      NET_FAILED: true,
      NET_PROXY: true,
      NET_REDIRECT: true,
      NET_TIMEOUT: true,
      NET_TLS: true,
      NET_TOO_LARGE: true,
    };
    expect(new Set(Object.values(WAYS_TO_FAIL).map(({ code }) => code))).toEqual(new Set(Object.keys(every)));
  });
});
