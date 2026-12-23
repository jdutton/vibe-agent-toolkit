/**
 * Local servers for the network tests, on 127.0.0.1 and a port the OS picks: web servers that record
 * what they were asked, a proxy that opens tunnels, and one that answers raw bytes. Each knows when
 * every connection made to it has closed, which is how a test sees that the client let go.
 */

import nodeHttp, { type IncomingHttpHeaders, type RequestListener } from 'node:http';
import nodeHttps from 'node:https';
import nodeNet, { type AddressInfo, type Server, type Socket } from 'node:net';

import { vi } from 'vitest';

import type { NetRequest } from '../../src/net.js';
import { selfSignedCert } from '../../src/testing/self-signed-cert.js';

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

  /** A proxy that answers CONNECT with `status`, and opens the tunnel when it is 200. */
  async tunnel(status: number): Promise<Listening> {
    const received: Received[] = [];
    const server = nodeHttp.createServer();
    server.on('connect', ({ method, url, headers }, client: Socket) => {
      received.push({ method, url, headers });
      if (status !== 200) {
        client.end(`HTTP/1.1 ${status} No\r\nX-Said: by the proxy\r\n\r\n`);
        return;
      }
      const { hostname, port } = new URL(`http://${url ?? ''}`);
      openTunnel(client, { host: hostname, port: Number(port) }, 'HTTP/1.1 200 OK\r\n\r\n');
    });
    return await this.#listen('http', server, received);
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

  async #web(scheme: string, server: nodeHttp.Server | nodeHttps.Server, answer: RequestListener): Promise<Listening> {
    const received: Received[] = [];
    server.on('request', (request, response) => {
      received.push({ method: request.method, url: request.url, headers: request.headers });
      answer(request, response);
    });
    return await this.#listen(scheme, server, received);
  }

  async #listen(scheme: string, server: Server, received: Received[]): Promise<Listening> {
    const accepted = new Accepted();
    server.on('connection', (socket) => accepted.add(socket));
    const { port } = await listening(server);
    this.#closers.push(async () => {
      accepted.destroyAll();
      await closed(server);
    });
    const at = `127.0.0.1:${port}`;
    return { port, at, origin: `${scheme}://${at}`, received, connections: () => accepted.count, allClosed: async () => await accepted.allClosed() };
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

async function listening(server: Server): Promise<AddressInfo> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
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

/** The proxy setting of a PAC file that `servers` serves, whose every answer is `answers` in turn. */
export async function pacNaming(servers: LocalServers, answers: readonly string[]): Promise<string> {
  const file = `function FindProxyForURL() { return ${JSON.stringify(answers.join('; '))}; }`;
  const { origin } = await servers.http((_request, response) => response.end(file));
  return `pac+${origin}/proxy.pac`;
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

/** A request that is read whole and never runs out of time. */
export const READ: NetRequest = {
  method: 'GET',
  userAgent: 'vat-test',
  maxRedirects: 5,
  connectTimeoutMs: NEVER_MS,
  responseTimeoutMs: NEVER_MS,
  body: { maxBytes: 1000, idleMs: NEVER_MS, totalMs: NEVER_MS },
};

/** A link check's request. */
export const CHECK: NetRequest = { ...READ, body: 'discard' };
