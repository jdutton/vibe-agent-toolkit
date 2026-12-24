/**
 * What the network entry does to a process of its own, from the built package: importing it loads no
 * third-party package, and a process that used it ends by itself, whatever became of its requests.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import type { RequestListener } from 'node:http';
import { buffer, text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { safePath } from '../../src/path-core.js';
import { CHECK, LocalServers, NEVER_MS, pacNaming, READ } from '../helpers/net-servers.js';

const NET = pathToFileURL(safePath.resolve(import.meta.dirname, '../../dist/net.js')).href;
const servers = new LocalServers();
let child: ChildProcess | undefined;

afterEach(async () => {
  // One that did not end by itself is what a failure here looks like.
  child?.kill();
  await servers.closeAll();
});

/** What `script` writes in a process of its own, which must end by itself with 0. */
async function outputOf(script: string): Promise<string> {
  const started = spawn(process.execPath, ['--input-type=module', '-e', script], { env: {}, stdio: ['ignore', 'pipe', 'inherit'] });
  child = started;
  const [output, [code]] = await Promise.all([text(started.stdout), once(started, 'exit')]);
  expect(code).toBe(0);
  return output;
}

describe('the built network entry', () => {
  it('loads no package until the first request', async () => {
    const { origin } = await servers.http((_request, response) => response.end());
    const script = String.raw`
      import { registerHooks } from 'node:module';
      const packages = [];
      registerHooks({ resolve(specifier, context, next) {
        if (!/^(?:node:|file:|[./])/u.test(specifier) && !context.parentURL?.includes('node_modules')) packages.push(specifier);
        return next(specifier, context);
      } });
      const { fetch } = await import(${JSON.stringify(NET)});
      const imported = [...packages];
      await fetch('webCheck', ${JSON.stringify(origin)}, ${JSON.stringify(CHECK)});
      console.log(JSON.stringify([imported, packages]));`;
    expect(JSON.parse(await outputOf(script))).toEqual([[], ['proxy-agent']]);
  });

  it('leaves nothing that keeps the process alive, answered or not', async () => {
    const endless = await servers.http((_request, response) => {
      response.write('and more to come');
    });
    const whole = await servers.http((_request, response) => response.end('body'));
    const silent = await servers.silent();
    const again = await servers.http((_request, response) => response.writeHead(429).end());
    const soon = { ...CHECK, responseTimeoutMs: 20 };
    // An address, so nothing looks a name up on the way to the proxy.
    const proxied = 'https://127.0.0.1:1';
    const socks = await servers.silent();
    const carrier = await servers.socks();
    const carried = await servers.http((_request, response) => response.end('body'));
    const requests = [
      [endless.origin, CHECK],
      [whole.origin, READ],
      [endless.origin, { ...READ, body: { maxBytes: 3, idleMs: NEVER_MS, totalMs: NEVER_MS } }],
      [endless.origin, { ...READ, body: { maxBytes: 100, idleMs: 20, totalMs: NEVER_MS } }],
      [silent.origin, soon],
      [`https://${silent.at}`, { ...CHECK, connectTimeoutMs: 20 }],
      [`http://127.0.0.1:${await servers.refusedPort()}`, CHECK],
      [proxied, { ...CHECK, connectTimeoutMs: 300 }],
      [carried.origin, READ],
    ];
    const script = `
      import { fetch } from ${JSON.stringify(NET)};
      const ended = [];
      for (const [url, request] of ${JSON.stringify(requests)}) {
        if (url === ${JSON.stringify(proxied)}) process.env.HTTPS_PROXY = ${JSON.stringify(`socks5://${socks.at}`)};
        if (url === ${JSON.stringify(carried.origin)}) process.env.HTTP_PROXY = ${JSON.stringify(`socks5://${carrier.at}`)};
        ended.push(await fetch('webCheck', url, request).then(({ status }) => status, ({ code }) => code));
      }
      const stop = new AbortController();
      const waiting = fetch('webCheck', ${JSON.stringify(again.origin)}, { ...${JSON.stringify(CHECK)}, retry429: { times: 1, withoutHeaderMs: ${NEVER_MS} }, signal: stop.signal });
      setTimeout(() => stop.abort(), 50);
      ended.push(await waiting.catch(({ code }) => code));
      console.log(JSON.stringify(ended));`;
    expect(JSON.parse(await outputOf(script))).toEqual([200, 200, 'NET_TOO_LARGE', 'NET_TIMEOUT', 'NET_TIMEOUT', 'NET_TIMEOUT', 'NET_FAILED', 'NET_PROXY', 200, 'NET_ABORTED']);
    expect(socks.connections()).toBe(1);
    expect(carrier.connections()).toBeGreaterThan(0);
  });
});

/**
 * Node 22.24.0, 24.24.0 and 26.15.0 refuse a request its connection when bytes wait on it unread
 * (https://github.com/nodejs/node/issues/68144), and a TLS server answers before it is asked anything.
 * Here its answer always waits: this thread is busy once a handshake has started, and the servers are in another process.
 */
it('an upload arrives once by every route, though the server is quicker than a busy client', async () => {
  const uploads: unknown[] = [];
  const take: RequestListener = (request, response) => {
    buffer(request).then((content) => {
      uploads.push([request.url, content.byteLength]);
      response.writeHead(201).end();
    }, () => response.destroy());
  };
  const [secure, plain] = await Promise.all([servers.https(take), servers.http(take)]);
  const [tunnel, tlsTunnel, socks] = await Promise.all([servers.tunnel(200), servers.tunnel(200, 'https'), servers.socks()]);
  const routes = [
    [`${secure.origin}/direct`, ''],
    [`${secure.origin}/tunnel`, tunnel.origin],
    [`${secure.origin}/tunnel-of-a-tls-proxy`, tlsTunnel.origin],
    [`${secure.origin}/socks`, `socks5://${socks.at}`],
    [`${secure.origin}/pac-direct`, await pacNaming(servers, ['DIRECT'])],
    [`${secure.origin}/pac-tunnel`, await pacNaming(servers, [`PROXY ${tunnel.at}`])],
    [`${secure.origin}/pac-socks`, await pacNaming(servers, [`SOCKS ${socks.at}`])],
    [`${plain.origin}/forwarded-by-a-tls-proxy`, (await servers.forward('https')).origin],
  ] as const;
  const upload = { ...READ, method: 'POST', route: 'environment' };
  const script = `
    import { syncBuiltinESMExports } from 'node:module';
    import tls from 'node:tls';
    const { connect } = tls;
    const beBusy = () => {
      const until = performance.now() + 20;
      while (performance.now() < until);
    };
    tls.connect = (options, ...rest) => {
      const socket = connect({ ...options, ca: ${JSON.stringify(servers.tls.cert)} }, ...rest);
      if (socket.connecting) socket.once('connect', beBusy);
      else beBusy();
      return socket;
    };
    syncBuiltinESMExports();
    const { fetch } = await import(${JSON.stringify(NET)});
    const ended = [];
    for (const [url, proxy] of ${JSON.stringify(routes)}) {
      process.env.ALL_PROXY = proxy;
      const request = { ...${JSON.stringify(upload)}, content: new Uint8Array(900) };
      ended.push([new URL(url).pathname, await fetch('serviceApi', url, request).then(({ status }) => status, ({ message }) => message)]);
    }
    console.log(JSON.stringify(ended));`;
  const paths = routes.map(([url]) => new URL(url).pathname);
  expect(JSON.parse(await outputOf(script))).toEqual(paths.map((path) => [path, 201]));
  expect(uploads).toEqual(paths.map((path) => [path, 900]));
});
