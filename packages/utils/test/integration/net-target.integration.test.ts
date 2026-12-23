/**
 * The URL that was checked is the only thing that says where a request goes. A path can be written to
 * look like another address, and every route to the target reads the path again: Node, the proxy
 * library, and each kind of proxy it speaks to. Here each server says what it was really asked.
 */

import nodeHttp, { type ClientRequest, type ServerResponse } from 'node:http';
import nodeHttps from 'node:https';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetch, type NetRequest, type NetResponse } from '../../src/net.js';
import { CHECK, type Listening, LocalServers, over, pacLater, pacNaming, pacRunning, resolveNoNames, stubProxyEnv, trust } from '../helpers/net-servers.js';

const TOKEN = 'Bearer token';
const WITH_TOKEN: NetRequest = { ...CHECK, headers: { Authorization: TOKEN } };
const BASIC = `Basic ${Buffer.from('bob:pw').toString('base64')}`;

const servers = new LocalServers();

beforeEach(() => {
  stubProxyEnv();
  resolveNoNames();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await servers.closeAll();
});

const check = async (url: string, request: NetRequest = CHECK): Promise<NetResponse> => await fetch('webCheck', url, request);
const ok = (_request: unknown, response: ServerResponse): void => {
  response.end('body');
};
const pacFile = async (...answers: readonly string[]): Promise<string> => await pacNaming(servers, answers);

/** What follows the host in a URL, and the path and query a server must be asked for. */
const WRITTEN: readonly (readonly [string, string])[] = [
  ['', '/'],
  ['?q', '/?q'],
  ['/?', '/?'],
  ['//', '//'],
  ['//evil.invalid/x', '//evil.invalid/x'],
  ['//evil.invalid:81/x', '//evil.invalid:81/x'],
  ['//eve:pw@evil.invalid/x', '//eve:pw@evil.invalid/x'],
  ['//[::1]/x', '//[::1]/x'],
  ['//a%20b/', '//a%20b/'],
  ['///evil.invalid/x', '///evil.invalid/x'],
  ['/.//evil.invalid/x', '//evil.invalid/x'],
  ['/a/..//evil.invalid/x', '//evil.invalid/x'],
  [String.raw`/\evil.invalid/x`, '//evil.invalid/x'],
  [String.raw`\\evil.invalid\x`, '//evil.invalid/x'],
  ['/%2F%2Fevil.invalid/x', '/%2F%2Fevil.invalid/x'],
  ['/%5C%5Cevil.invalid/x', '/%5C%5Cevil.invalid/x'],
  ['/@evil.invalid/x', '/@evil.invalid/x'],
  ['/http://evil.invalid/x', '/http://evil.invalid/x'],
  ['/go?to=http://evil.invalid/', '/go?to=http://evil.invalid/'],
  ['/a%2Fb%23c/100%?q=%20#//evil.invalid', '/a%2Fb%23c/100%?q=%20'],
];
const ASKED = WRITTEN.map(([, asked]) => asked);

/** Who names an HTTP proxy, and the setting that does it. */
const NAMED_BY: readonly (readonly [string, (proxy: Listening) => Promise<string>])[] = [
  ['the environment names', async (proxy) => proxy.origin],
  ['a PAC file names', async (proxy) => await pacFile(`PROXY ${proxy.at}`)],
];

/** Ask `origin` for every way of writing a path, one after the other. */
async function askAll(origin: string): Promise<void> {
  for (const [written] of WRITTEN) await check(`${origin}${written}`, WITH_TOKEN);
}

const asked = ({ received }: Listening): unknown[] => received.map(({ url, headers }) => [url, headers.host, headers.authorization]);

describe('every way of writing a path reaches the host that was checked, as it was written', () => {
  it('directly', async () => {
    const target = await servers.http(ok);
    await askAll(target.origin);
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
  });

  it.each(NAMED_BY)('through a forwarding proxy %s', async (_what, setting) => {
    const proxy = await servers.http(ok);
    stubProxyEnv({ HTTP_PROXY: await setting(proxy) });
    for (const host of ['wiki.invalid', 'wiki.invalid:443', '[::1]:81']) await askAll(over('http', host));
    expect(asked(proxy)).toEqual(['wiki.invalid', 'wiki.invalid:443', '[::1]:81'].flatMap((host) => ASKED.map((path) => [`http://${host}${path}`, host, TOKEN])));
  });

  it.each(NAMED_BY)('through a tunnel %s', async (_what, setting) => {
    trust(servers.tls.cert);
    const target = await servers.https(ok);
    const proxy = await servers.tunnel(200);
    stubProxyEnv({ HTTPS_PROXY: await setting(proxy) });
    await askAll(target.origin);
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
    expect(asked(proxy)).toEqual(ASKED.map(() => [target.at, target.at, undefined]));
  });

  it.each([
    ['a SOCKS proxy the environment names', async (proxy: Listening) => `socks5://${proxy.at}`],
    ['a SOCKS proxy a PAC file names', async (proxy: Listening) => await pacFile(`SOCKS ${proxy.at}`)],
  ])('through %s', async (_what, setting) => {
    const target = await servers.http(ok);
    const proxy = await servers.socks();
    stubProxyEnv({ ALL_PROXY: await setting(proxy) });
    await askAll(target.origin);
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
    expect(proxy.connections()).toBe(ASKED.length);
  });

  it('where a PAC file says to go directly', async () => {
    const target = await servers.http(ok);
    stubProxyEnv({ ALL_PROXY: await pacFile('DIRECT') });
    await askAll(target.origin);
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
  });
});

/** Start a server of `scheme` whose certificate, if it has one, is trusted. */
async function targetOver(scheme: 'http' | 'https'): Promise<Listening> {
  if (scheme === 'http') return await servers.http(ok);
  trust(servers.tls.cert);
  return await servers.https(ok);
}

describe('over https, every way of writing a path reaches the host that was checked', () => {
  it.each([
    ['directly', async () => undefined],
    ['through a SOCKS proxy', async () => `socks5://${(await servers.socks()).at}`],
  ])('%s', async (_what, setting) => {
    const target = await targetOver('https');
    stubProxyEnv({ HTTPS_PROXY: (await setting()) ?? '' });
    await askAll(target.origin);
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
  });
});

/** Ask a `scheme` target for every way of writing a path, and say what the script was given each time. */
async function scriptSees(scheme: 'http' | 'https', route: (scheme: string) => Promise<string>): Promise<{ readonly target: Listening; readonly seen: unknown[] }> {
  const target = await targetOver(scheme);
  const told = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  stubProxyEnv({ ALL_PROXY: await pacRunning(servers, `alert(JSON.stringify([url, host])); return ${JSON.stringify(await route(scheme))};`) });
  await askAll(target.origin);
  return { target, seen: told.mock.calls.map(([, said]) => JSON.parse(String(said)) as unknown) };
}

describe('a PAC file\'s script', () => {
  /** Each route a script can choose, and the answer that chooses it. */
  const ROUTES: readonly (readonly [string, (scheme: string) => Promise<string>])[] = [
    ['to go directly', async () => 'DIRECT'],
    ['an HTTP proxy', async (scheme) => `PROXY ${(await (scheme === 'https' ? servers.tunnel(200) : servers.http(ok))).at}`],
    ['a SOCKS proxy', async () => `SOCKS ${(await servers.socks()).at}`],
  ];

  it.each(ROUTES)('that names %s is given an https URL without its path and query, which the target is still asked for', async (_what, route) => {
    const { target, seen } = await scriptSees('https', route);
    expect(seen).toEqual(ASKED.map(() => [`${target.origin}/`, '127.0.0.1']));
    expect(asked(target)).toEqual(ASKED.map((path) => [path, target.at, TOKEN]));
  });

  it.each(ROUTES)('that names %s is given a plain http URL whole', async (_what, route) => {
    const { target, seen } = await scriptSees('http', route);
    expect(seen).toEqual(ASKED.map((path) => [`${target.origin}${path}`, '127.0.0.1']));
  });
});

describe('through a forwarding proxy', () => {
  it('a login in the URL goes to its own host after a 401', async () => {
    const proxy = await servers.http((_request, response) => {
      response.writeHead(401, { 'www-authenticate': 'Basic' }).end();
    });
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    await check(over('http', 'bob:pw@wiki.invalid//evil.invalid/x'));
    expect(asked(proxy)).toEqual([undefined, BASIC].map((login) => [over('http', 'wiki.invalid//evil.invalid/x'), 'wiki.invalid', login]));
  });

  it.each([['with a header', WITH_TOKEN, TOKEN], ['without one', CHECK, undefined]])('a redirect to a path that looks like a host stays on its own, %s', async (_what, request, token) => {
    const proxy = await servers.http((asking, response) => {
      response.writeHead(asking.url?.endsWith('/start') === true ? 302 : 200, { location: '/.//evil.invalid/x' }).end();
    });
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    await check(over('http', 'wiki.invalid/start'), request);
    expect(asked(proxy)).toEqual(['/start', '//evil.invalid/x'].map((path) => [`http://wiki.invalid${path}`, 'wiki.invalid', token]));
  });

  it('the proxy is given its own login', async () => {
    const proxy = await servers.http(ok);
    stubProxyEnv({ HTTP_PROXY: over('http', `bob:pw@${proxy.at}`) });
    await check(over('http', 'wiki.invalid//evil.invalid/x'));
    expect(proxy.received[0]?.headers['proxy-authorization']).toBe(BASIC);
  });
});

describe('a target that is not the one checked', () => {
  const misread = (at: string): object => ({ code: 'NET_FAILED', message: `request to ${at} not sent: the proxy library read another address from it` });

  it.each([
    ['http', over('http', 'evil.invalid/x')],
    ['https', 'https://evil.invalid/'],
  ] as const)('is refused before a route is chosen, when the library reads another one over %s', async (scheme, other) => {
    const target = await targetOver(scheme);
    const { ProxyAgent } = await import('proxy-agent');
    const connect = ProxyAgent.prototype.connect;
    vi.spyOn(ProxyAgent.prototype, 'connect').mockImplementation(async function (this: InstanceType<typeof ProxyAgent>, request, options) {
      request.path = other;
      return await connect.call(this, request, options);
    });
    await expect(check(target.origin, WITH_TOKEN)).rejects.toMatchObject(misread(target.at));
    expect(target.received).toEqual([]);
  });

  it('is refused before anything is sent, when the library asks a proxy for another one', async () => {
    const proxy = await servers.http(ok);
    stubProxyEnv({ HTTP_PROXY: proxy.origin });
    const { HttpProxyAgent } = await httpProxyAgent();
    vi.spyOn(HttpProxyAgent.prototype, 'setRequestProps').mockImplementation((request: { path: string }) => {
      request.path = over('http', 'evil.invalid/x');
    });
    await expect(check(over('http', 'wiki.invalid/x'), WITH_TOKEN)).rejects.toMatchObject(misread('wiki.invalid:80'));
    await proxy.allClosed();
    expect(proxy.received).toEqual([]);
  });

  it('is refused before anything is sent, when the library would have a proxy ask for an https one', async () => {
    const proxy = await servers.http(ok);
    const { ProxyAgent } = await import('proxy-agent');
    const { HttpProxyAgent } = await httpProxyAgent();
    vi.spyOn(ProxyAgent.prototype, 'connect').mockImplementation(async () => new HttpProxyAgent(proxy.origin) as never);
    await expect(check('https://wiki.invalid/', WITH_TOKEN)).rejects.toMatchObject(misread('wiki.invalid:443'));
    await proxy.allClosed();
    expect(proxy.received).toEqual([]);
  });

  it.each([['Host', 'a Host'], ['host', 'a Host'], ['Expect', 'an Expect']])('cannot be named by a caller\'s %s header', async (name, named) => {
    const target = await servers.http(ok);
    await expect(check(target.origin, { ...CHECK, headers: { [name]: 'evil.invalid' } })).rejects.toMatchObject({
      code: 'NET_FAILED',
      message: `request to ${target.at} not sent: ${named} header cannot be set`,
    });
    expect(target.connections()).toBe(0);
  });
});

/** Write a request's headers as soon as it is made, as Node does for some reasons of its own. The certificate here is trusted. */
function writeEarly(module: typeof nodeHttp | typeof nodeHttps): void {
  const request = module.request.bind(module) as (options: object) => ClientRequest;
  vi.spyOn(module, 'request').mockImplementation(((options: object) => {
    const made = request({ ...options, ca: servers.tls.cert });
    made.flushHeaders();
    return made;
  }) as never);
}

describe('a request whose headers were written before its route was known', () => {
  it.each([
    ['directly', async () => undefined],
    ['through a tunnel', async () => (await servers.tunnel(200)).origin],
    ['through a SOCKS proxy', async () => `socks5://${(await servers.socks()).at}`],
    ['directly by a PAC file', async () => await pacFile('DIRECT')],
  ])('is not sent over https %s: it asks for the origin, not for the page', async (_what, setting) => {
    const target = await servers.https(ok);
    stubProxyEnv({ HTTPS_PROXY: (await setting()) ?? '' });
    writeEarly(nodeHttps);
    await expect(check(`${target.origin}/page`, WITH_TOKEN)).rejects.toMatchObject({ code: 'NET_FAILED', message: `request to ${target.at} not sent: it was written before its route was known` });
    await target.allClosed();
    expect(target.received).toEqual([]);
  });

  it('is sent over plain http, where it names the whole URL', async () => {
    const target = await servers.http(ok);
    writeEarly(nodeHttp);
    await check(`${target.origin}/page`);
    expect(target.received.map(({ url }) => url)).toEqual([`${target.origin}/page`]);
  });
});

/** Headers that say how a connection is used or how a body is framed. */
const FRAMING: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'Connection: keep-alive': { Connection: 'keep-alive', 'Keep-Alive': 'timeout=5' },
  'Connection naming headers': { Connection: 'close, X-Key', 'X-Key': 'v' },
  'Content-Length': { 'Content-Length': '0' },
  'Transfer-Encoding': { 'Transfer-Encoding': 'chunked' },
  'Proxy-Authorization': { 'Proxy-Authorization': BASIC },
  'Proxy-Connection': { 'Proxy-Connection': 'keep-alive' },
  'TE and Date': { TE: 'trailers', Date: 'Thu, 01 Jan 2026 00:00:00 GMT' },
};

describe('a caller\'s header about the connection or the body changes neither the target nor the page', () => {
  it.each(Object.entries(FRAMING))('%s', async (_what, headers) => {
    const request = { ...CHECK, headers };
    const names = Object.keys(headers).map((name) => name.toLowerCase());
    const sent = ({ received }: Listening): unknown[] => received.map(({ url, headers: got }) => [url, got.host, names.map((name) => got[name])]);
    const plain = await servers.http(ok);
    const secure = await targetOver('https');
    const forwarding = await servers.http(ok);
    const tunnel = await servers.tunnel(200);
    const values = Object.values(headers);
    await check(`${plain.origin}/page`, request);
    await check(`${secure.origin}/page`, request);
    stubProxyEnv({ HTTP_PROXY: forwarding.origin, HTTPS_PROXY: tunnel.origin });
    await check(`${plain.origin}/page`, request);
    await check(`${secure.origin}/page`, request);
    expect(sent(plain)).toEqual([['/page', plain.at, values]]);
    expect(sent(secure)).toEqual([['/page', secure.at, values], ['/page', secure.at, values]]);
    expect(forwarding.received.map(({ url, headers: got }) => [url, got.host])).toEqual([[`${plain.origin}/page`, plain.at]]);
    expect(tunnel.received.map(({ url }) => url)).toEqual([secure.at]);
  });

  it('Upgrade: websocket, which sends plain http through a tunnel as well', async () => {
    const target = await servers.http(ok);
    const tunnel = await servers.tunnel(200);
    stubProxyEnv({ HTTP_PROXY: tunnel.origin });
    expect(await check(`${target.origin}/page`, { ...CHECK, headers: { Upgrade: 'websocket' } })).toMatchObject({ status: 200, forwarded: false });
    expect(target.received.map(({ url, headers }) => [url, headers.host])).toEqual([['/page', target.at]]);
    expect(tunnel.received.map(({ url }) => url)).toEqual([target.at]);
  });
});

/** The library's class for a forwarding proxy, as the library itself loads it. */
async function httpProxyAgent(): Promise<{ readonly HttpProxyAgent: { new (proxy: string): object; readonly prototype: { setRequestProps: (request: { path: string }) => void } } }> {
  const { proxies } = await import('proxy-agent');
  return { HttpProxyAgent: (await proxies.http[0]()) as never };
}

describe('a PAC file', () => {
  const PLAIN = over('http', 'wiki.invalid/');

  it('that names a forwarding proxy has its answers marked, which may be its own', async () => {
    const proxy = await servers.http((_request, response) => {
      response.writeHead(403).end();
    });
    stubProxyEnv({ ALL_PROXY: await pacFile(`PROXY ${proxy.at}`) });
    expect(await check(PLAIN)).toMatchObject({ status: 403, forwarded: true });
  });

  it('that sends plain http directly, or over SOCKS, has none marked', async () => {
    const target = await servers.http(ok);
    const socks = await servers.socks();
    for (const answer of ['DIRECT', `SOCKS ${socks.at}`]) {
      stubProxyEnv({ ALL_PROXY: await pacFile(answer) });
      expect(await check(target.origin)).toMatchObject({ status: 200, forwarded: false });
    }
  });

  it('whose proxy refuses a login, or hangs up on the request, fails as a proxy', async () => {
    const refuses = await servers.http((_request, response) => {
      response.writeHead(407).end();
    });
    const hangsUp = await servers.raw((socket) => socket.once('data', () => socket.destroy()));
    for (const proxy of [refuses, hangsUp]) {
      stubProxyEnv({ ALL_PROXY: await pacFile(`PROXY ${proxy.at}`) });
      await expect(check(PLAIN)).rejects.toMatchObject({ code: 'NET_PROXY', message: expect.stringContaining('the configured proxy') });
      expect(proxy.connections()).toBe(1);
    }
  });

  it('whose target hangs up, or is not there, leaves the failure the target\'s', async () => {
    const hangsUp = await servers.raw((socket) => socket.once('data', () => socket.destroy()));
    stubProxyEnv({ ALL_PROXY: await pacFile('DIRECT') });
    await expect(check(hangsUp.origin)).rejects.toMatchObject({ code: 'NET_FAILED', message: `ECONNRESET ${hangsUp.at} (socket hang up)` });
    const at = `127.0.0.1:${await servers.refusedPort()}`;
    await expect(check(over('http', at))).rejects.toMatchObject({ code: 'NET_FAILED', message: `connect ECONNREFUSED ${at}` });
  });

  it('whose first proxy is not there falls back to the next answer', async () => {
    const target = await servers.http(ok);
    const pac = await pacLater(servers);
    stubProxyEnv({ ALL_PROXY: pac.setting });
    const gone = `PROXY 127.0.0.1:${await servers.refusedPort()}`;
    pac.answer(gone, 'DIRECT');
    expect(await check(target.origin, WITH_TOKEN)).toMatchObject({ status: 200, forwarded: false });
    // The library wrote the request for the first proxy, and nothing public takes that back: every server must accept a whole URL.
    expect(asked(target)).toEqual([[`${target.origin}/`, target.at, TOKEN]]);
    pac.answer('DIRECT', gone);
    await expect(check(over('http', `127.0.0.1:${await servers.refusedPort()}`))).rejects.toMatchObject({ code: 'NET_PROXY' });
  });

  it('that cannot be loaded fails as a proxy, and its server is not named as one', async () => {
    const at = `127.0.0.1:${await servers.refusedPort()}`;
    stubProxyEnv({ ALL_PROXY: `pac+http://${at}/` });
    await expect(check(PLAIN)).rejects.toMatchObject({ code: 'NET_PROXY', message: 'proxy failed: connect ECONNREFUSED the configured proxy' });
  });
});
