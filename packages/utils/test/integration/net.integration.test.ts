/**
 * The network primitive against real servers on 127.0.0.1: what reaches each server, what comes
 * back, what is counted and timed, and that every connection is closed whatever happened. A bound
 * under test is short; every other one is a time no test reaches.
 */

import nodeDns from 'node:dns';
import type { ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import nodeTls from 'node:tls';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ioTimer } from '../../src/io/place/io-timing.js';
import { fetch, type NetRequest, type NetResponse } from '../../src/net.js';
import { readIoIntent, readWorkCounters, resetWorkCounterState } from '../../src/work-counters.js';
import { ioDeltaSinceReset } from '../helpers/io-delta.js';
import { CHECK, type Listening, LocalServers, over, pacNaming, READ, resolveNoNames, stubProxyEnv, trust } from '../helpers/net-servers.js';

const TOKEN = 'Bearer token';
const WITH_TOKEN: NetRequest = { ...CHECK, headers: { Authorization: TOKEN, 'X-Key': 'key' } };
const BASIC = `Basic ${Buffer.from('bob:pw').toString('base64')}`;
/** A bound that is meant to run out. */
const SOON_MS = 20;
/** One that is meant to run out, but only after a proxy here was reached. */
const REACHED_MS = 300;

const servers = new LocalServers();

beforeEach(() => {
  stubProxyEnv();
  resetWorkCounterState();
  ioTimer.reset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ioTimer.reset();
  await servers.closeAll();
});

const check = async (url: string, request: NetRequest = CHECK): Promise<NetResponse> => await fetch('webCheck', url, request);

const redirectTo = (location: string) => (_request: unknown, response: ServerResponse): void => {
  response.writeHead(302, { location }).end();
};
const ok = (_request: unknown, response: ServerResponse): void => {
  response.end('body');
};
const challenge = (_request: unknown, response: ServerResponse): void => {
  response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
};

/** The `Authorization` of each request a server received. */
const authorizations = (server: Listening): (string | undefined)[] => server.received.map(({ headers }) => headers.authorization);

describe('an answer', () => {
  it('is its status, headers and body, with the request sent as it was asked', async () => {
    const server = await servers.http((_request, response) => {
      response.setHeader('set-cookie', ['a=1', 'b=2']);
      response.writeHead(404, { 'x-kind': 'missing' }).end('nothing');
    });
    const answer = await check(`${server.origin}/a%2Fb?q=1#part`, READ);
    expect([answer.status, answer.headers['x-kind'], answer.headers['set-cookie']]).toEqual([404, 'missing', 'a=1, b=2']);
    expect(Buffer.from(answer.body ?? []).toString()).toBe('nothing');
    expect(server.received).toEqual([
      {
        method: 'GET',
        url: '/a%2Fb?q=1',
        headers: { accept: '*/*', 'accept-encoding': 'identity', connection: 'keep-alive', host: server.at, 'user-agent': 'vat-test' },
      },
    ]);
    await server.allClosed();
  });

  it('to a link check has no body: the connection closes with it still coming', async () => {
    const server = await servers.http((_request, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' }).write('not gzip, and never ended');
    });
    expect(await check(server.origin)).toMatchObject({ status: 200, body: null });
    await server.allClosed();
    expect(readWorkCounters()['io.net.bytes']).toBe(0);
  });

  it.each([
    ['a chunk that is not one', 'Transfer-Encoding: chunked\r\n\r\nZZZ\r\nbad'],
    ['bytes past the length it declares', 'Content-Length: 1\r\n\r\nxHTTP/9 more'],
  ])('to a link check is settled by its headers, though %s comes with them', async (_what, rest) => {
    const server = await servers.raw((socket) => socket.once('data', () => socket.write(`HTTP/1.1 200 OK\r\nX-Kind: here\r\n${rest}`)));
    expect(await check(server.origin)).toMatchObject({ status: 200, headers: { 'x-kind': 'here' }, body: null });
    await server.allClosed();
  });

  it('that is a redirect is followed, though its body is malformed', async () => {
    const target = await servers.http(ok);
    const server = await servers.raw((socket) => {
      socket.once('data', () => socket.write(`HTTP/1.1 302 Found\r\nLocation: ${target.origin}/\r\nTransfer-Encoding: chunked\r\n\r\nZZZ\r\nbad`));
    });
    expect((await check(server.origin)).status).toBe(200);
  });

  it('to HEAD has an empty body, whatever length it declares', async () => {
    const server = await servers.http((_request, response) => {
      response.writeHead(200, { 'content-length': '5000' }).end();
    });
    expect((await check(server.origin, { ...READ, method: 'HEAD' })).body).toEqual(new Uint8Array());
    expect(server.received[0]?.method).toBe('HEAD');
  });
});

describe('a direct connection', () => {
  it('is made to an IPv6 address, which a URL brackets', async ({ skip }) => {
    const server = (await servers.httpOnIpv6(ok)) ?? skip('this machine has no IPv6 loopback address');
    expect((await check(`${server.origin}/x`)).status).toBe(200);
    expect(server.received.map(({ url, headers }) => [url, headers.host])).toEqual([['/x', server.at]]);
  });

  it('is made to port 443 for an https URL that names none', async () => {
    const server = await servers.https(ok);
    const connect = nodeTls.connect.bind(nodeTls) as (options: nodeTls.ConnectionOptions) => nodeTls.TLSSocket;
    const asked: unknown[] = [];
    // Nothing here may listen on 443, so the connection that asks for it is made to the server's port.
    vi.spyOn(nodeTls, 'connect').mockImplementation(((options: nodeTls.ConnectionOptions) => {
      asked.push([options.host, options.port]);
      return connect({ ...options, port: server.port, ca: servers.tls.cert });
    }) as never);
    expect((await check('https://127.0.0.1/x')).status).toBe(200);
    expect(asked).toEqual([['127.0.0.1', 443]]);
    expect(server.received.map(({ url, headers }) => [url, headers.host])).toEqual([['/x', '127.0.0.1']]);
  });
});

/** Each way a request can go: the scheme it asks for, and the setting that sends it through a proxy. */
const ROUTES = {
  'directly, http': { scheme: 'http', proxy: null },
  'directly, https': { scheme: 'https', proxy: null },
  'through a proxy that forwards': { scheme: 'http', proxy: async () => await via(await servers.forward(), 'http') },
  'through a tunnel': { scheme: 'https', proxy: async () => await via(await servers.tunnel(200), 'http') },
  'through a SOCKS proxy, http': { scheme: 'http', proxy: async () => await via(await servers.socks(), 'socks5') },
  'through a SOCKS proxy, https': { scheme: 'https', proxy: async () => await via(await servers.socks(), 'socks5') },
  'through a SOCKS proxy a PAC file names': {
    scheme: 'http',
    proxy: async () => {
      const proxy = await servers.socks();
      return { proxy, setting: await pacNaming(servers, [`SOCKS ${proxy.at}`]) };
    },
  },
} as const;
const via = async (proxy: Listening, scheme: string): Promise<{ proxy: Listening; setting: string }> => await Promise.resolve({ proxy, setting: over(scheme, proxy.at) });

describe.each(Object.entries(ROUTES))('a request that goes %s', (_route, { scheme, proxy: start }) => {
  /** A server reached this way, and what waits until neither it nor the proxy has a connection open. */
  const reached = async (answer: (request: unknown, response: ServerResponse) => void): Promise<{ server: Listening; allClosed: () => Promise<unknown> }> => {
    if (scheme === 'https') trust(servers.tls.cert);
    const server = await servers[scheme](answer);
    const started = await start?.();
    if (started !== undefined) stubProxyEnv({ ALL_PROXY: started.setting });
    return {
      server,
      allClosed: async () => {
        expect(started?.proxy.connections() ?? 1).toBe(1);
        await Promise.all([server.allClosed(), started?.proxy.allClosed()]);
      },
    };
  };

  it('does not ask for the connection to be closed, which cuts a long body short at some servers, and closes it once answered', async () => {
    const { server, allClosed } = await reached(ok);
    expect(Buffer.from((await check(server.origin, READ)).body ?? []).toString()).toBe('body');
    expect(server.received.map(({ headers }) => [headers.connection, headers['proxy-connection']?.toString().toLowerCase() ?? 'keep-alive'])).toEqual([['keep-alive', 'keep-alive']]);
    await allClosed();
  });

  it('leaves no connection open when it is cancelled', async () => {
    const stop = new AbortController();
    const { server, allClosed } = await reached((_request, response) => {
      response.write('x', () => stop.abort());
    });
    await expect(check(server.origin, { ...READ, signal: stop.signal })).rejects.toMatchObject({ code: 'NET_ABORTED' });
    await allClosed();
  });

  it('leaves no connection open when it fails', async () => {
    const { server, allClosed } = await reached((_request, response) => {
      response.write('x'.repeat(1001));
    });
    await expect(check(server.origin, READ)).rejects.toMatchObject({ code: 'NET_TOO_LARGE' });
    await allClosed();
  });
});

describe('a hop to another origin', () => {
  it('drops every caller header and keeps the user agent, and a hop back restores nothing', async () => {
    const home = await servers.http((request, response) => {
      if (request.url === '/start') redirectTo(`${away.origin}/`)(request, response);
      else ok(request, response);
    });
    const away = await servers.http((request, response) => redirectTo(`${home.origin}/end`)(request, response));
    expect((await check(`${home.origin}/start`, WITH_TOKEN)).status).toBe(200);
    expect(home.received.map(({ headers }) => [headers.authorization, headers['x-key'], headers['user-agent']])).toEqual([
      [TOKEN, 'key', 'vat-test'],
      [undefined, undefined, 'vat-test'],
    ]);
    expect(away.received[0]?.headers).toEqual({ accept: '*/*', connection: 'keep-alive', host: away.at, 'user-agent': 'vat-test' });
  });

  it('from https to http drops them too', async () => {
    trust(servers.tls.cert);
    const plain = await servers.http(ok);
    const secure = await servers.https(redirectTo(`${plain.origin}/`));
    expect((await check(secure.origin, WITH_TOKEN)).status).toBe(200);
    expect(authorizations(secure)).toEqual([TOKEN]);
    expect(authorizations(plain)).toEqual([undefined]);
  });

  it('never sends the login a Location carries', async () => {
    const away = await servers.http(challenge);
    const home = await servers.http(redirectTo(`http://eve:pw@${away.at}/`));
    expect((await check(home.origin)).status).toBe(401);
    expect(authorizations(away)).toEqual([undefined]);
  });
});

describe('a login in the URL', () => {
  it('is sent after a 401 asking for Basic, once', async () => {
    const server = await servers.http(challenge);
    expect((await check(`http://bob:pw@${server.at}/`)).status).toBe(401);
    expect(authorizations(server)).toEqual([undefined, BASIC]);
  });

  it('is never sent to another origin that asks for it', async () => {
    const away = await servers.http(challenge);
    const home = await servers.http(redirectTo(`${away.origin}/`));
    expect((await check(`http://bob:pw@${home.at}/`)).status).toBe(401);
    expect([...authorizations(home), ...authorizations(away)]).toEqual([undefined, undefined]);
  });
});

describe('a 429', () => {
  it('is asked again, after the wait', async () => {
    let asked = 0;
    const server = await servers.http((_request, response) => {
      asked += 1;
      response.writeHead(asked === 1 ? 429 : 200).end();
    });
    const answer = await check(server.origin, { ...CHECK, retry429: { times: 2, withoutHeaderMs: 1 } });
    expect([answer.status, server.received.length]).toEqual([200, 2]);
  });
});

describe('a body that is read', () => {
  it.each([
    ['declares more than the bound', { 'content-length': '1001' }, 0],
    ['sends more than the bound', {}, 1001],
  ])('is refused when it %s', async (_what, headers, bytes) => {
    const server = await servers.http((_request, response) => {
      response.writeHead(200, headers);
      response.flushHeaders();
      if (bytes > 0) response.write('x'.repeat(bytes));
    });
    await expect(check(server.origin, READ)).rejects.toMatchObject({ code: 'NET_TOO_LARGE', message: `the body from ${server.at} is larger than 1000 bytes` });
    await server.allClosed();
  });

  it('is refused when it is encoded, and none of it is read', async () => {
    const server = await servers.http((_request, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' }).write('compressed');
    });
    await expect(check(server.origin, READ)).rejects.toMatchObject({ code: 'NET_ENCODED', message: `the body from ${server.at} is encoded (gzip)` });
    expect(readWorkCounters()['io.net.bytes']).toBe(0);
    await server.allClosed();
  });

  it.each([
    ['an error, its body unread', 503, READ, null],
    ['an answer that has no body', 304, READ, null],
    ['HEAD, whose body is empty', 200, { ...READ, method: 'HEAD' as const }, new Uint8Array()],
    ['a discarded body', 200, CHECK, null],
  ])('keeps the status when it is encoded: %s', async (_what, status, request, body) => {
    const server = await servers.http((_request, response) => {
      response.writeHead(status, { 'content-encoding': 'gzip' }).end(status === 503 ? 'compressed' : undefined);
    });
    expect(await check(server.origin, request)).toMatchObject({ status, body });
    expect(readWorkCounters()['io.net.bytes']).toBe(0);
  });

  it('counts its bytes', async () => {
    const server = await servers.http((_request, response) => {
      response.end('x'.repeat(1000));
    });
    const { body } = await check(server.origin, READ);
    expect([body?.byteLength, readWorkCounters()['io.net.bytes']]).toEqual([1000, 1000]);
  });

  it('fails when the next bytes do not come in time', async () => {
    const server = await servers.http((_request, response) => {
      response.write('x');
    });
    const body = { maxBytes: 1000, idleMs: SOON_MS, totalMs: 600_000 };
    await expect(check(server.origin, { ...READ, body })).rejects.toMatchObject({ code: 'NET_TIMEOUT', message: `no body within ${SOON_MS} ms from ${server.at}` });
    await server.allClosed();
  });

  it('fails when the whole takes too long, however steadily it comes', async () => {
    const server = await servers.http((_request, response) => {
      const dripping = setInterval(() => response.write('x'), 1);
      response.once('close', () => clearInterval(dripping));
    });
    const body = { maxBytes: 1_000_000, idleMs: 600_000, totalMs: SOON_MS };
    await expect(check(server.origin, { ...READ, body })).rejects.toMatchObject({
      code: 'NET_TIMEOUT',
      message: `the whole body did not come within ${SOON_MS} ms from ${server.at}`,
    });
    await server.allClosed();
  });

  it('has no total time when none is stated, however slowly it comes', async () => {
    const server = await servers.http((_request, response) => {
      response.write('x');
      setTimeout(() => response.end('y'), SOON_MS);
    });
    const { body } = await check(server.origin, { ...READ, body: { maxBytes: 1000, idleMs: 600_000, totalMs: null } });
    expect(Buffer.from(body ?? []).toString()).toBe('xy');
  });

  it('fails when it is cut short', async () => {
    const server = await servers.raw((socket) => {
      socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart'));
    });
    await expect(check(server.origin, READ)).rejects.toMatchObject({ code: 'NET_FAILED' });
  });
});

describe('a server that fails', () => {
  it('by never answering is a timeout, and the connection is closed', async () => {
    const server = await servers.silent();
    await expect(check(server.origin, { ...CHECK, responseTimeoutMs: SOON_MS })).rejects.toMatchObject({
      code: 'NET_TIMEOUT',
      message: `no answer within ${SOON_MS} ms from ${server.at}`,
    });
    await server.allClosed();
  });

  it('by never finishing its TLS handshake is a timeout, and the connection is closed', async () => {
    const server = await servers.silent();
    await expect(check(`https://${server.at}/`, { ...CHECK, connectTimeoutMs: SOON_MS })).rejects.toMatchObject({
      code: 'NET_TIMEOUT',
      message: `no connection within ${SOON_MS} ms from ${server.at}`,
    });
    await server.allClosed();
  });

  it('by hanging up, or by not speaking HTTP, is a failure', async () => {
    const hangsUp = await servers.raw((socket) => socket.destroy());
    const talksElse = await servers.raw((socket) => socket.end('220 mail ready\r\n'));
    await expect(check(hangsUp.origin)).rejects.toMatchObject({ code: 'NET_FAILED' });
    await expect(check(talksElse.origin)).rejects.toMatchObject({ code: 'NET_FAILED' });
  });

  it.each(['http', 'https'] as const)('by switching to another protocol over %s is a failure at once', async (scheme) => {
    trust(servers.tls.cert);
    const server = await servers[scheme](ok);
    server.onUpgrade((socket) => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'));
    const asking = { ...CHECK, headers: { Connection: 'Upgrade', Upgrade: 'other' } };
    await expect(check(server.origin, asking)).rejects.toMatchObject({ code: 'NET_FAILED', message: `${server.at} switched to another protocol (status 101)` });
    await server.allClosed();
  });

  it('by switching to another protocol over SOCKS is let go, though no signal reaches that connection', async () => {
    const proxy = await servers.socks();
    const server = await servers.raw((socket) => socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n')));
    stubProxyEnv({ ALL_PROXY: `socks5://${proxy.at}` });
    await expect(check(server.origin)).rejects.toMatchObject({ code: 'NET_FAILED', message: `${server.at} switched to another protocol (status 101)` });
    await Promise.all([proxy.allClosed(), server.allClosed()]);
  });

  it('by switching to another protocol unasked is a failure at once', async () => {
    const server = await servers.raw((socket) => socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n')));
    await expect(check(server.origin)).rejects.toMatchObject({ code: 'NET_FAILED', message: `${server.at} switched to another protocol (status 101)` });
    await server.allClosed();
  });

  it('by having a certificate nobody vouches for is TLS, never skipped', async () => {
    const server = await servers.https(ok);
    await expect(check(server.origin)).rejects.toMatchObject({ code: 'NET_TLS', message: 'TLS failed (DEPTH_ZERO_SELF_SIGNED_CERT)' });
    expect(server.received).toEqual([]);
    await server.allClosed();
  });

  it('by refusing at every address of its name says so', async () => {
    const port = await servers.refusedPort();
    // Two addresses make Node try each in turn and throw an AggregateError whose message is empty.
    vi.spyOn(nodeDns, 'lookup').mockImplementation(((_name: string, _options: unknown, done: (error: null, found: object[]) => void) => {
      done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
    }) as never);
    await expect(check(`http://localhost:${port}/`)).rejects.toMatchObject({ code: 'NET_FAILED', message: `connect ECONNREFUSED localhost:${port}` });
  });

  it('by redirecting to what is not http is one failure', async () => {
    const server = await servers.http(redirectTo('ftp://127.0.0.1/'));
    await expect(check(server.origin)).rejects.toMatchObject({ code: 'NET_REDIRECT' });
    await server.allClosed();
  });
});

describe('a request Node refuses to send', () => {
  it('fails without quoting the header', async () => {
    const server = await servers.http(ok);
    await expect(check(server.origin, { ...CHECK, headers: { Authorization: 'Bearer a\nb' } })).rejects.toMatchObject({
      code: 'NET_FAILED',
      message: `request to ${server.at} not sent: a header could not be sent (ERR_INVALID_CHAR)`,
    });
    expect(server.connections()).toBe(0);
  });
});

describe('an abort', () => {
  const ABORTED = { code: 'NET_ABORTED', message: 'the request was aborted' };

  it('before the start makes no request', async () => {
    const server = await servers.http(ok);
    await expect(check(server.origin, { ...CHECK, signal: AbortSignal.abort('why') })).rejects.toMatchObject(ABORTED);
    expect(ioDeltaSinceReset()).toEqual({});
  });

  it.each([
    ['for the answer', 'http', CHECK],
    ['for the handshake', 'https', CHECK],
  ])('while waiting %s closes the connection', async (_what, scheme, request) => {
    const stop = new AbortController();
    const server = await servers.raw((socket) => socket.once('data', () => stop.abort()));
    await expect(check(`${scheme}://${server.at}/`, { ...request, signal: stop.signal })).rejects.toMatchObject(ABORTED);
    await server.allClosed();
  });

  it('while reading the body closes the connection', async () => {
    const stop = new AbortController();
    const server = await servers.http((_request, response) => {
      response.write('x', () => stop.abort());
    });
    await expect(check(server.origin, { ...READ, signal: stop.signal })).rejects.toMatchObject(ABORTED);
    await server.allClosed();
  });

  it('while waiting to ask again ends the wait', async () => {
    const stop = new AbortController();
    const server = await servers.http((_request, response) => {
      response.once('close', () => stop.abort());
      response.writeHead(429).end();
    });
    await expect(check(server.origin, { ...CHECK, retry429: { times: 1, withoutHeaderMs: 600_000 }, signal: stop.signal })).rejects.toMatchObject(ABORTED);
    expect(server.received).toHaveLength(1);
  });

  it('while a proxy opens a tunnel closes the connection to it', async () => {
    const stop = new AbortController();
    const proxy = await servers.raw((socket) => socket.once('data', () => stop.abort()));
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    await expect(check('https://target.invalid/', { ...CHECK, signal: stop.signal })).rejects.toMatchObject(ABORTED);
    await proxy.allClosed();
  });
});

/** Settles as the library's walk through the PAC file's answers does. */
async function walked(): Promise<() => Promise<unknown>> {
  const { proxies } = await import('proxy-agent');
  const { prototype } = await proxies['pac+http'][0]();
  const walk = vi.spyOn(prototype, 'connect');
  return async () => await walk.mock.results[0]?.value;
}

describe('an abort while a SOCKS proxy is being tried', () => {
  it('ends the walk: the proxies after it are never asked', async () => {
    const stop = new AbortController();
    const first = await servers.raw((socket) => socket.once('data', () => stop.abort()));
    const next = await servers.raw((socket) => socket.destroy());
    const walk = await walked();
    stubProxyEnv({ ALL_PROXY: await pacNaming(servers, [`SOCKS ${first.at}`, `SOCKS ${next.at}`, `SOCKS4 ${next.at}`]) });
    await expect(check('https://127.0.0.1:1/', { ...CHECK, signal: stop.signal })).rejects.toMatchObject({ code: 'NET_ABORTED' });
    first.hangUp();
    await expect(walk()).rejects.toMatchObject({ code: 'NET_ABORTED' });
    expect([first.connections(), next.connections()]).toEqual([1, 0]);
  });

  it.each([
    ['http', 'a PAC file names'],
    ['https', 'a PAC file names'],
    ['http', 'the environment names'],
    ['https', 'the environment names'],
  ] as const)('leaves the one connection being opened, which is closed once it is made: %s, by a proxy %s', async (scheme, named) => {
    const stop = new AbortController();
    const greeted = Promise.withResolvers<Socket>();
    const target = await servers[scheme](ok);
    const proxy = await servers.raw((socket) => {
      socket.once('data', () => {
        greeted.resolve(socket);
        stop.abort();
      });
    });
    const walk = await walked();
    const byPac = named === 'a PAC file names';
    stubProxyEnv({ ALL_PROXY: byPac ? await pacNaming(servers, [`SOCKS ${proxy.at}`]) : `socks5://${proxy.at}` });
    await expect(check(target.origin, { ...CHECK, signal: stop.signal })).rejects.toMatchObject({ code: 'NET_ABORTED' });
    const socket = await greeted.promise;
    socket.once('data', () => socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])));
    socket.write(Buffer.from([5, 0]));
    if (byPac) expect(await walk()).toBeInstanceOf(Socket);
    await proxy.allClosed();
    expect(target.connections()).toBe(0);
  });
});

describe('a proxy', () => {
  /** Addresses, so nothing looks a name up on the way to the proxy. Nothing listens there. */
  const TARGET = 'https://127.0.0.1:1/';
  const PLAIN_TARGET = over('http', '127.0.0.1:1/');

  it('is used where the environment says, and not for a host it exempts', async () => {
    const proxy = await servers.http(ok);
    const target = await servers.http(ok);
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    await check(`${target.origin}/x`);
    expect([proxy.received[0]?.url, target.received.length]).toEqual([`${target.origin}/x`, 0]);
    stubProxyEnv({ HTTP_PROXY: proxy.origin, NO_PROXY: '127.0.0.1' });
    await check(`${target.origin}/x`);
    expect([proxy.received.length, target.received.length]).toEqual([1, 1]);
  });

  it('that forwards plain http marks its answers, which may be its own', async () => {
    trust(servers.tls.cert);
    const target = await servers.http(ok);
    const secure = await servers.https(ok);
    const forwarding = await servers.http((_request, response) => {
      response.writeHead(403).end();
    });
    const tunnel = await servers.tunnel(200);
    stubProxyEnv({ HTTP_PROXY: forwarding.origin, HTTPS_PROXY: tunnel.origin });
    expect(await check(target.origin)).toMatchObject({ status: 403, forwarded: true });
    expect(await check(secure.origin)).toMatchObject({ status: 200, forwarded: false });
    stubProxyEnv();
    expect(await check(target.origin)).toMatchObject({ status: 200, forwarded: false });
  });

  it('that forwards marks the answer of a later hop it had no part in: it may have chosen the way there', async () => {
    trust(servers.tls.cert);
    const blockPage = await servers.https((_request, response) => {
      response.writeHead(403).end();
    });
    const proxy = await servers.http(redirectTo(`${blockPage.origin}/blocked`));
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    expect(await check(PLAIN_TARGET)).toMatchObject({ status: 403, forwarded: true });
  });

  it('opens a tunnel to an https target, and is told no caller header', async () => {
    trust(servers.tls.cert);
    const target = await servers.https(ok);
    const proxy = await servers.tunnel(200);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    const answer = await check(target.origin, { ...READ, headers: { Authorization: TOKEN } });
    expect(Buffer.from(answer.body ?? []).toString()).toBe('body');
    expect([authorizations(target), authorizations(proxy)]).toEqual([[TOKEN], [undefined]]);
    await Promise.all([proxy.allClosed(), target.allClosed()]);
  });

  it('that opened a tunnel does not lend the target its name: the certificate must be for the host asked', async () => {
    trust(servers.tls.cert);
    const target = await servers.https(ok);
    const proxy = await servers.tunnel(200);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    await expect(check(`https://localhost:${target.port}/`)).rejects.toMatchObject({ code: 'NET_TLS', message: 'TLS failed (ERR_TLS_CERT_ALTNAME_INVALID)' });
  });

  it('that opened a tunnel leaves a bad certificate the target\'s', async () => {
    const target = await servers.https(ok);
    const proxy = await servers.tunnel(200);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    await expect(check(target.origin)).rejects.toMatchObject({ code: 'NET_TLS' });
    await proxy.allClosed();
  });

  it.each([403, 407, 502])('that refuses the tunnel with %i fails as a proxy, never as the target\'s status', async (status) => {
    const proxy = await servers.tunnel(status);
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    await expect(check(TARGET)).rejects.toMatchObject({ code: 'NET_PROXY', message: `proxy failed: ${proxy.at} refused with status ${status}` });
    await proxy.allClosed();
  });

  it('that wants a login for plain http fails as a proxy', async () => {
    const proxy = await servers.http((_request, response) => {
      response.writeHead(407).end();
    });
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    await expect(check(PLAIN_TARGET)).rejects.toMatchObject({ code: 'NET_PROXY' });
    await proxy.allClosed();
  });

  it.each(['http', 'https', 'socks5'])('of scheme %s that is not there fails as a proxy', async (scheme) => {
    const at = `127.0.0.1:${await servers.refusedPort()}`;
    stubProxyEnv({ ALL_PROXY: `${scheme}://user:pw@${at}` });
    for (const target of [TARGET, PLAIN_TARGET]) {
      const failure = await check(target).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'NET_PROXY' });
      expect(String(failure)).toContain(at);
    }
  });

  it.each(['garbage\r\n\r\n', '220 mail ready\r\n\r\n', 'HTTP/1.1 7 No\r\n\r\n'])('that answers the tunnel with %j is said not to speak HTTP', async (said) => {
    const proxy = await servers.raw((socket) => socket.once('data', () => socket.write(said)));
    stubProxyEnv({ HTTPS_PROXY: proxy.origin });
    await expect(check(TARGET)).rejects.toMatchObject({ code: 'NET_PROXY', message: `proxy failed: ${proxy.at} did not answer with HTTP` });
    await proxy.allClosed();
  });

  it.each(['socks5', 'socks4'])('of scheme %s is not blamed for a target whose name does not resolve here', async (scheme) => {
    const proxy = await servers.silent();
    resolveNoNames();
    stubProxyEnv({ ALL_PROXY: `${scheme}://${proxy.at}` });
    await expect(check('https://target.invalid/')).rejects.toMatchObject({ code: 'NET_FAILED', message: 'getaddrinfo ENOTFOUND target.invalid:443' });
    stubProxyEnv({ ALL_PROXY: `${scheme}://proxy.invalid` });
    await expect(check(TARGET)).rejects.toMatchObject({ code: 'NET_PROXY' });
  });

  it.each(['http', 'socks5'])('of scheme %s that accepts and says nothing fails as a proxy in time, and is let go', async (scheme) => {
    const proxy = await servers.silent();
    stubProxyEnv({ ALL_PROXY: `${scheme}://${proxy.at}` });
    await expect(check(TARGET, { ...CHECK, connectTimeoutMs: REACHED_MS })).rejects.toMatchObject({ code: 'NET_PROXY' });
    expect(proxy.connections()).toBe(1);
    await proxy.allClosed();
  });

  it('over SOCKS reaches the target, whose certificate is still judged', async () => {
    const secure = await servers.https(ok);
    const plain = await servers.http(ok);
    const proxy = await servers.socks();
    stubProxyEnv({ ALL_PROXY: `socks5://${proxy.at}` });
    expect((await check(plain.origin)).status).toBe(200);
    await expect(check(secure.origin)).rejects.toMatchObject({ code: 'NET_TLS' });
    await proxy.allClosed();
  });

  it('over SOCKS is timed only while it connects: the connection keeps no bound of its own', async () => {
    const target = await servers.http(ok);
    const proxy = await servers.socks();
    stubProxyEnv({ ALL_PROXY: `socks5://${proxy.at}` });
    const bounds = vi.spyOn(Socket.prototype, 'setTimeout');
    await check(target.origin, { ...CHECK, connectTimeoutMs: 54_321 });
    const bounded = bounds.mock.contexts[bounds.mock.calls.findIndex(([ms]) => ms === 54_321)];
    expect(bounded).toBeInstanceOf(Socket);
    expect(bounds.mock.calls.findLast((_call, at) => bounds.mock.contexts[at] === bounded)?.[0]).toBe(0);
  });

  it.each([over('gopher', 'user:pw@127.0.0.1'), over('http', 'user:pw/@127.0.0.1')])('setting that cannot be used fails without a connection: %s', async (setting) => {
    stubProxyEnv({ ALL_PROXY: setting });
    const failure = await check(TARGET).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'NET_PROXY' });
    expect(String(failure)).not.toMatch(/user|pw/u);
  });
});

describe('counting and timing', () => {
  it('counts and times every request a call makes, and each redirect it follows', async () => {
    const server = await servers.http((request, response) => {
      if (request.url === '/start') redirectTo('/end')(request, response);
      else if (request.headers.authorization === undefined) challenge(request, response);
      else ok(request, response);
    });
    ioTimer.start();
    await fetch('webContent', `http://bob:pw@${server.at}/start`, READ);
    expect(ioDeltaSinceReset()).toEqual({
      'io.net.requests': 3,
      'io.net.requests.loopback': 3,
      'io.net.redirects': 1,
      'io.net.bytes': 4,
      'io.place.network': 3,
    });
    expect(ioTimer.read().rows.map(({ op, place, mode, calls }) => [op, place, mode, calls])).toEqual([['io.net.requests', 'network', 'async', 3]]);
    expect(ioTimer.read().inFlight.filter(({ open }) => open > 0)).toEqual([]);
  });

  it('times nothing while timing is off', async () => {
    const server = await servers.http(ok);
    await check(server.origin);
    expect([ioTimer.read().rows, ioTimer.clockPairs]).toEqual([[], 0]);
  });

  it('counts a remote host as one, refused or not', async () => {
    resolveNoNames();
    await expect(check(over('http', 'nothing.invalid/'))).rejects.toMatchObject({ message: 'getaddrinfo ENOTFOUND nothing.invalid:80' });
    expect(ioDeltaSinceReset()).toEqual({ 'io.net.requests': 1, 'io.net.requests.remote': 1, 'io.place.network': 1 });
  });

  it('notes a purpose that does not reach the network, naming no URL', async () => {
    const server = await servers.http(ok);
    await fetch('vatState', server.origin, CHECK);
    expect(readWorkCounters()['io.place.purposeMismatch']).toBe(1);
    expect(readIoIntent()).toMatchObject({ 'net.fetch': { purposeMismatch: { count: 1, paths: ['network'] } } });
  });
});
