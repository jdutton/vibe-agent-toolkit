/**
 * A POST or a DELETE against real servers on 127.0.0.1: it is one request, whatever it is answered, and a
 * failure says how much of it can have reached the server.
 */

import { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetch, type NetError, type NetResponse } from '../../src/net.js';
import { readWorkCounters, resetWorkCounterState } from '../../src/work-counters.js';
import { type Listening, LocalServers, over, READ, resolveNoNames, stubProxyEnv, trust, type WriteRequest } from '../helpers/net-servers.js';

const KEY = 'made-up-key';
/** Every byte value, over several pieces and not a whole number of them. */
const CONTENT = Uint8Array.from({ length: 200_001 }, (_byte, at) => at % 256);
const { maxRedirects: _reads, ...BOUNDS } = READ;
const POST: WriteRequest = { ...BOUNDS, method: 'POST', route: 'environment', content: CONTENT, headers: { 'X-Key': KEY } };
const DELETE: WriteRequest = { ...POST, method: 'DELETE', content: null };
const WRITES = [['POST', POST], ['DELETE', DELETE]] as const;
/** A bound that is meant to run out. */
const SOON_MS = 20;

const servers = new LocalServers();
/** The content of each request that was read whole. */
let contents: Buffer[] = [];

beforeEach(() => {
  stubProxyEnv();
  resetWorkCounterState();
  contents = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await servers.closeAll();
});

const write = async (url: string, request: WriteRequest = POST): Promise<NetResponse> => await fetch('serviceApi', url, request);
const failing = async (url: string, request?: WriteRequest): Promise<NetError> =>
  await write(url, request).then(
    ({ status }) => expect.fail(`answered ${status}`),
    (error: unknown) => error as NetError,
  );

/** Answer once the whole request was read. */
const reading =
  (answer: (response: ServerResponse) => void): RequestListener =>
  (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      contents.push(Buffer.concat(chunks));
      answer(response);
    });
  };
const created = reading((response) => response.writeHead(201).end('made'));

/** A server that says `answer` to the first bytes of a request, then does `then` with the connection. */
const saying = async (answer: string, then: (socket: Socket) => void): Promise<Listening> =>
  await servers.raw((socket) => {
    socket.resume();
    socket.once('data', () => socket.write(answer, () => then(socket)));
  });

describe('a write', () => {
  it('sends its content byte for byte, once, with its length', async () => {
    const server = await servers.http(created);
    const answer = await write(`${server.origin}/things?beta=true`);
    expect([answer.status, Buffer.from(answer.body ?? []).toString()]).toEqual([201, 'made']);
    expect(contents.map((content) => content.equals(CONTENT))).toEqual([true]);
    expect(server.received).toEqual([
      {
        method: 'POST',
        url: '/things?beta=true',
        headers: {
          accept: '*/*',
          'accept-encoding': 'identity',
          connection: 'keep-alive',
          'content-length': '200001',
          host: server.at,
          'user-agent': 'vat-test',
          'x-key': KEY,
        },
      },
    ]);
    await server.allClosed();
  });

  it.each([
    ['an empty POST', { ...POST, content: new Uint8Array() }, '0'],
    ['a POST with none', { ...POST, content: null }, '0'],
    ['a DELETE with none', DELETE, undefined],
  ] as const)('%s ends where its headers do', async (_what, request, length) => {
    const server = await servers.http(created);
    expect((await write(server.origin, request)).status).toBe(201);
    expect(contents).toEqual([Buffer.alloc(0)]);
    expect(server.received[0]?.headers['content-length']).toBe(length);
    expect(server.received[0]?.headers['transfer-encoding']).toBeUndefined();
  });

  describe.each(WRITES)('%s', (_method, request) => {
    it.each([301, 302, 303, 307, 308])('is not made again at another origin when it is answered %i', async (status) => {
      const away = await servers.http(created);
      const server = await servers.http(reading((response) => response.writeHead(status, { location: `${away.origin}/` }).end('moved')));
      expect(await write(server.origin, request)).toMatchObject({ status, body: new Uint8Array(Buffer.from('moved')) });
      expect([server.received.length, away.connections()]).toEqual([1, 0]);
    });

    it.each([
      [307, { location: '/again' }],
      [401, { 'www-authenticate': 'Basic realm="x"' }],
      [429, { 'retry-after': '0' }],
      [503, { 'retry-after': '0' }],
    ])('is not made again when it is answered %i', async (status, headers) => {
      const server = await servers.http(reading((response) => response.writeHead(status, headers).end()));
      expect((await write(`http://bob:pw@${server.at}/`, request)).status).toBe(status);
      expect(server.received.map(({ headers: got }) => got.authorization)).toEqual([undefined]);
      expect(readWorkCounters()['io.net.requests']).toBe(1);
    });
  });

  it('that a server refuses before reading it all is answered', async () => {
    const server = await saying('HTTP/1.1 413 Too Large\r\nContent-Length: 2\r\n\r\nno', () => undefined);
    expect(await write(server.origin, { ...POST, content: new Uint8Array(50_000_000) })).toMatchObject({ status: 413, body: new Uint8Array(Buffer.from('no')) });
    await server.allClosed();
  });
});

it.each([
  ['a 204', 'HTTP/1.1 204 No Content\r\nContent-Encoding: gzip\r\n\r\n', 204],
  ['a length of 0', 'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 0\r\n\r\n', 200],
])('an answer with no body is an answer, though %s calls it encoded', async (_what, said, status) => {
  const server = await saying(said, (socket) => socket.end());
  expect(await write(server.origin, DELETE)).toMatchObject({ status, body: new Uint8Array() });
});

describe('the route a write states', () => {
  it.each([['http', 'HTTP_PROXY'], ['https', 'HTTPS_PROXY']] as const)('direct: a proxy named for %s is never asked', async (scheme, variable) => {
    const proxy = scheme === 'http' ? await servers.http(created) : await servers.tunnel(200);
    stubProxyEnv({ [variable]: proxy.origin, ALL_PROXY: proxy.origin });
    const server = await servers[scheme](created);
    trust(servers.tls.cert);
    expect(await write(server.origin, { ...POST, route: 'direct' })).toMatchObject({ status: 201, forwarded: false });
    expect([server.received.length, proxy.connections()]).toEqual([1, 0]);
  });

  it('environment: the proxy it names is asked', async () => {
    const proxy = await servers.http(created);
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    expect(await write('http://a.test/', POST)).toMatchObject({ status: 201, forwarded: true });
    expect(proxy.received.map(({ url }) => url)).toEqual(['http://a.test/']);
  });
});

describe('a write that fails says', () => {
  const nothingSent = { contentSent: null, status: null };

  it.each(WRITES)('nothing was sent, when there was no connection for the %s', async (_method, request) => {
    expect(await failing(`http://127.0.0.1:${await servers.refusedPort()}/`, request)).toMatchObject({ code: 'NET_FAILED', ...nothingSent });
  });

  it('nothing was sent, when the certificate is not trusted', async () => {
    const server = await servers.https(created);
    expect(await failing(server.origin)).toMatchObject({ code: 'NET_TLS', ...nothingSent });
    expect(server.received).toEqual([]);
  });

  it('nothing was sent, when a proxy refused the tunnel', async () => {
    const proxy = await servers.tunnel(403);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    resolveNoNames();
    expect(await failing('https://a.invalid/')).toMatchObject({ code: 'NET_PROXY', ...nothingSent });
    expect(proxy.received.map(({ headers }) => headers['x-key'])).toEqual([undefined]);
  });

  it('nothing was sent, when a handshake never ends', async () => {
    const server = await servers.silent();
    expect(await failing(`https://${server.at}/`, { ...POST, connectTimeoutMs: SOON_MS })).toMatchObject({ code: 'NET_TIMEOUT', ...nothingSent });
  });

  it('nothing was sent, when a header cannot be', async () => {
    const server = await servers.http(created);
    expect(await failing(server.origin, { ...POST, headers: { 'X-Key': `${KEY}\n` } })).toMatchObject({ code: 'NET_FAILED', ...nothingSent });
    expect(server.received).toEqual([]);
  });

  it.each([{ 'Content-Length': '1' }, { 'transfer-encoding': 'chunked' }])('nothing was sent, when a header misstates where the content ends: %o', async (headers) => {
    const server = await servers.http(created);
    expect(await failing(server.origin, { ...POST, headers })).toMatchObject({ code: 'NET_FAILED', ...nothingSent });
    expect(server.connections()).toBe(0);
  });

  it.each([
    ['all of a small content', { ...POST, content: new Uint8Array(10) }, 10],
    ['none of a content there is not', DELETE, 0],
  ] as const)('%s was, when the server read it and left', async (_what, request, contentSent) => {
    const server = await servers.http(reading((response) => response.destroy()));
    expect(await failing(server.origin, request)).toMatchObject({ code: 'NET_FAILED', contentSent, status: null });
    expect(server.received).toHaveLength(1);
  });

  it('it went, when a proxy that forwards it refused it: only the proxy knows how far', async () => {
    const proxy = await servers.http(reading((response) => response.writeHead(407).end()));
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    expect(await failing(over('http', 'a.invalid/'))).toMatchObject({ code: 'NET_PROXY', contentSent: CONTENT.byteLength, status: 407 });
  });

  it('it went, when no answer came', async () => {
    const server = await servers.http(reading(() => undefined));
    expect(await failing(server.origin, { ...DELETE, responseTimeoutMs: SOON_MS })).toMatchObject({ code: 'NET_TIMEOUT', contentSent: 0, status: null });
  });

  it('how much was handed over, when the server stops reading', async () => {
    const server = await servers.raw((socket) => socket.pause());
    const content = new Uint8Array(50_000_000);
    const { code, contentSent } = await failing(server.origin, { ...POST, content, responseTimeoutMs: SOON_MS });
    expect(code).toBe('NET_TIMEOUT');
    expect(contentSent).toBeGreaterThan(0);
    expect(contentSent).toBeLessThan(content.byteLength);
  });

  it.each([
    ['is cut short', 'HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nx', 'NET_FAILED', 200],
    ['is too large', 'HTTP/1.1 201 Created\r\nContent-Length: 5000\r\n\r\n', 'NET_TOO_LARGE', 201],
    ['is encoded', 'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 1\r\n\r\nx', 'NET_ENCODED', 200],
    ['switches protocol', 'HTTP/1.1 101 Switching\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n', 'NET_FAILED', 101],
  ])('what it was answered, when the answer %s', async (_how, said, code, status) => {
    const server = await saying(said, (socket) => socket.end());
    expect(await failing(server.origin, DELETE)).toMatchObject({ code, contentSent: 0, status });
  });
});

describe('through a tunnel', () => {
  it('the proxy is shown neither header nor content', async () => {
    trust(servers.tls.cert);
    const target = await servers.https(created);
    const proxy = await servers.tunnel(200);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    expect((await write(`${target.origin}/x`)).status).toBe(201);
    expect(contents.map((content) => content.equals(CONTENT))).toEqual([true]);
    expect(proxy.received).toEqual([{ method: 'CONNECT', url: target.at, headers: { host: target.at, 'proxy-connection': 'Keep-Alive' } }]);
  });
});
