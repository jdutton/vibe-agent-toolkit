/**
 * Local servers for the network tests, on 127.0.0.1 and a port the OS picks: web servers that record
 * what they were asked, a proxy that opens tunnels, and one that answers raw bytes. Each knows when
 * every connection made to it has closed, which is how a test sees that the client let go.
 */

import nodeDns from 'node:dns';
import nodeHttp, { type IncomingHttpHeaders, type RequestListener } from 'node:http';
import nodeHttps from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import nodeNet, { type AddressInfo, type Server, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

import { onTestFinished, vi } from 'vitest';

import type { NetReadRequest, NetRequest } from '../../src/net.js';
import { selfSignedCert } from '../../src/testing/self-signed-cert.js';

const LOOPBACK = '127.0.0.1';
const LOOPBACK_6 = '::1';

/** One request a server received. */
export interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
}

/** A listening server. */
export interface Listening {
  readonly port: number;
  /** `host:port`. */
  readonly at: string;
  /** `http://host:port`, or https. */
  readonly origin: string;
  readonly received: Received[];
  /** How many connections were made to it. */
  readonly connections: () => number;
  /** Hand over the connection of a request that asks for another protocol. It closes when the client leaves. */
  readonly onUpgrade: (accept: (socket: Socket) => void) => void;
  /** Close every connection made to it. */
  readonly hangUp: () => void;
  /** Resolves when no connection made to it is open. */
  readonly allClosed: () => Promise<void>;
}

/** The connections a server accepted. */
class Accepted {
  count = 0;
  readonly #open = new Set<Socket>();
  #idle = Promise.withResolvers<void>();

  add(socket: Socket): void {
    if (this.#open.size === 0) this.#idle = Promise.withResolvers<void>();
    this.count += 1;
    this.#open.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      this.#open.delete(socket);
      if (this.#open.size === 0) this.#idle.resolve();
    });
  }

  async allClosed(): Promise<void> {
    if (this.#open.size > 0) await this.#idle.promise;
  }

  destroyAll(): void {
    for (const socket of this.#open) socket.destroy();
  }
}

/** Starts servers, and closes every one it started. */
export class LocalServers {
  readonly #closers: (() => Promise<void>)[] = [];

  /** The certificate every https server here has. */
  readonly tls = selfSignedCert();

  async http(answer: RequestListener): Promise<Listening> {
    return await this.#web('http', nodeHttp.createServer(), answer);
  }

  /** One on the IPv6 loopback address; `null` where the machine has none. */
  async httpOnIpv6(answer: RequestListener): Promise<Listening | null> {
    const addresses = Object.values(networkInterfaces()).flatMap((named) => named ?? []);
    if (!addresses.some(({ address }) => address === LOOPBACK_6)) return null;
    return await this.#web('http', nodeHttp.createServer(), answer, LOOPBACK_6);
  }

  async https(answer: RequestListener): Promise<Listening> {
    return await this.#web('https', nodeHttps.createServer(this.tls), answer);
  }

  /** A server that hands each connection over as it is. */
  async raw(accept: (socket: Socket) => void): Promise<Listening> {
    return await this.#listen('http', nodeNet.createServer(accept), []);
  }

  /** A server that accepts, reads and never says anything. Reading is how it learns the client left. */
  async silent(): Promise<Listening> {
    return await this.raw((socket) => socket.resume());
  }

  /** A proxy that answers CONNECT with `status`, and opens the tunnel when it is 200. `scheme` is how the proxy itself is reached. */
  async tunnel(status: number, scheme: 'http' | 'https' = 'http'): Promise<Listening> {
    const received: Received[] = [];
    const server = scheme === 'https' ? nodeHttps.createServer(this.tls) : nodeHttp.createServer();
    server.on('connect', ({ method, url, headers }, client: Socket) => {
      received.push({ method, url, headers });
      if (status !== 200) {
        client.end(`HTTP/1.1 ${status} No\r\nX-Said: by the proxy\r\n\r\n`);
        return;
      }
      const { hostname, port } = new URL(`http://${url ?? ''}`);
      openTunnel(client, { host: hostname, port: Number(port) }, 'HTTP/1.1 200 OK\r\n\r\n');
    });
    return await this.#listen(scheme, server, received);
  }

  /** A proxy that asks the target itself, with the headers it was sent. `scheme` is how the proxy itself is reached. */
  async forward(scheme: 'http' | 'https' = 'http'): Promise<Listening> {
    return await this[scheme]((request, response) => {
      const asked = nodeHttp.request(request.url ?? '', { method: request.method, headers: request.headers, agent: false }, (answer) => {
        response.writeHead(answer.statusCode ?? 0, answer.headers);
        answer.pipe(response);
      });
      asked.on('error', () => response.destroy());
      response.once('close', () => asked.destroy());
      request.pipe(asked);
    });
  }

  /** A SOCKS5 proxy that asks for no login and connects to whatever IPv4 address it is told. */
  async socks(): Promise<Listening> {
    return await this.raw((client) => {
      client.once('data', () => {
        client.write(Buffer.from([5, 0]));
        client.once('data', (asked: Buffer) => {
          const target = { host: [...asked.subarray(4, 8)].join('.'), port: asked.readUInt16BE(8) };
          openTunnel(client, target, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        });
      });
    });
  }

  /** A port nothing listens on. */
  async refusedPort(): Promise<number> {
    const server = nodeNet.createServer();
    const { port } = await listening(server);
    await closed(server);
    return port;
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.#closers.splice(0).map((close) => close()));
  }

  async #web(scheme: string, server: nodeHttp.Server | nodeHttps.Server, answer: RequestListener, address = LOOPBACK): Promise<Listening> {
    const received: Received[] = [];
    // It would otherwise close a connection the client forgot, and hide that it did.
    server.keepAliveTimeout = 0;
    server.on('request', (request, response) => {
      received.push({ method: request.method, url: request.url, headers: request.headers });
      answer(request, response);
    });
    return await this.#listen(scheme, server, received, address);
  }

  async #listen(scheme: string, server: Server, received: Received[], address = LOOPBACK): Promise<Listening> {
    const accepted = new Accepted();
    server.on('connection', (socket) => accepted.add(socket));
    const { port } = await listening(server, address);
    this.#closers.push(async () => {
      accepted.destroyAll();
      await closed(server);
    });
    const host = address === LOOPBACK_6 ? '[::1]' : address;
    const at = `${host}:${port}`;
    return {
      port,
      at,
      origin: `${scheme}://${at}`,
      received,
      connections: () => accepted.count,
      hangUp: () => accepted.destroyAll(),
      onUpgrade: (accept) => {
        // A web server leaves its own half open when the client leaves.
        server.on('upgrade', (_request, socket: Socket) => accept(socket.resume().once('end', () => socket.destroy())));
      },
      allClosed: async () => await accepted.allClosed(),
    };
  }
}

/** Connect to `target`, tell `client` so, and pass bytes both ways until either leaves. */
function openTunnel(client: Socket, target: { readonly host: string; readonly port: number }, opened: string | Uint8Array): void {
  const upstream = nodeNet.connect(target, () => {
    client.write(opened);
    upstream.pipe(client).pipe(upstream);
  });
  upstream.on('error', () => client.destroy());
  // The pipe stops reading the client when its target leaves, and an unread socket never learns it closed.
  upstream.on('close', () => client.resume());
  client.on('close', () => upstream.destroy());
}

async function listening(server: Server, address = LOOPBACK): Promise<AddressInfo> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, address, resolve);
  await promise;
  return server.address() as AddressInfo;
}

async function closed(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  await promise;
}

/** Take the machine's own proxy settings away, and set `named` instead. */
export function stubProxyEnv(named: Readonly<Record<string, string>> = {}): void {
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    vi.stubEnv(name.toLowerCase(), '');
    vi.stubEnv(name, named[name] ?? '');
  }
}

const pacScript = (body: string): string => `function FindProxyForURL(url, host) { ${body} }`;
const answering = (answers: readonly string[]): string => `return ${JSON.stringify(answers.join('; '))};`;

/** The proxy setting of a PAC file that `servers` serves, whose every answer is `answers` in turn. */
export async function pacNaming(servers: LocalServers, answers: readonly string[]): Promise<string> {
  return await pacRunning(servers, answering(answers));
}

/** One whose answers are said once its server listens: a port that must stay closed is picked after that, or the server could take it. */
export async function pacLater(servers: LocalServers): Promise<{ readonly setting: string; readonly answer: (...answers: readonly string[]) => void }> {
  let script = '';
  const { origin } = await servers.http((_request, response) => response.end(pacScript(script)));
  return {
    setting: `pac+${origin}/proxy.pac`,
    answer: (...answers) => {
      script = answering(answers);
    },
  };
}

/** The proxy setting of a PAC file that `servers` serves, whose function's body is `script`. */
export async function pacRunning(servers: LocalServers, script: string): Promise<string> {
  const { origin } = await servers.http((_request, response) => response.end(pacScript(script)));
  return `pac+${origin}/proxy.pac`;
}

/** For this test, no name resolves, and none is looked up for real. An address is still its own answer. */
export function resolveNoNames(): void {
  const lookup = nodeDns.lookup.bind(nodeDns) as (...asked: unknown[]) => void;
  const spy = vi.spyOn(nodeDns, 'lookup').mockImplementation(((name: string, options: unknown, done: (error: Error) => void) => {
    if (nodeNet.isIP(name) === 0) process.nextTick(done, Object.assign(new Error(name), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: name }));
    else lookup(name, options, done);
  }) as never);
  // The SOCKS agent reads it as a named import, which keeps the real one until told.
  syncBuiltinESMExports();
  onTestFinished(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
}

/** Let `node:https` trust `cert`, which no caller of `fetch` can ask for. */
export function trust(cert: string): void {
  const request = nodeHttps.request.bind(nodeHttps) as (options: nodeHttps.RequestOptions) => nodeHttp.ClientRequest;
  vi.spyOn(nodeHttps, 'request').mockImplementation(((options: nodeHttps.RequestOptions) => request({ ...options, ca: cert })) as never);
}

/** `scheme://rest`: a URL of the plain schemes these tests must use. */
export const over = (scheme: string, rest: string): string => `${scheme}://${rest}`;

/** A time no test reaches: a wait this long ends by what the test does, or the test hangs. */
export const NEVER_MS = 600_000;

export type WriteRequest = Exclude<NetRequest, NetReadRequest>;

/** A request that is read whole and never runs out of time. */
export const READ: NetReadRequest = {
  method: 'GET',
  userAgent: 'vat-test',
  maxRedirects: 5,
  connectTimeoutMs: NEVER_MS,
  responseTimeoutMs: NEVER_MS,
  body: { maxBytes: 1000, idleMs: NEVER_MS, totalMs: NEVER_MS },
};

/** A link check's request. */
export const CHECK: NetReadRequest = { ...READ, body: 'discard' };
