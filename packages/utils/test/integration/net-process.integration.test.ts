/**
 * What the network entry does to a process of its own, from the built package: importing it loads no
 * third-party package, and a process that used it ends by itself, whatever became of its requests.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { safePath } from '../../src/path-core.js';
import { CHECK, LocalServers, NEVER_MS, READ } from '../helpers/net-servers.js';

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
