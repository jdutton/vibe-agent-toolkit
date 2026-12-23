/**
 * The three servers a parity row can reach, all on 127.0.0.1 with ephemeral ports: a site, a TLS
 * site whose certificate nobody trusts, and a proxy. Together they keep one log, in arrival order.
 */

import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { selfSignedCert } from '@vibe-agent-toolkit/utils/testing';

/** Each server's origin, such as `http://127.0.0.1:<port>`. */
export interface ParityAddresses {
  readonly site: string;
  readonly tlsSite: string;
  readonly proxy: string;
}

export interface ParityServers {
  readonly at: ParityAddresses;
  /** Every request so far, such as `HEAD /ok`, with ports normalised. */
  requests(): string[];
  /** Replace each server's own `host:port` with its name. Nothing else in a text is touched. */
  normalise(text: string): string;
  close(): Promise<void>;
}

/** The host name the proxy refuses with a 403 of its own, tunnel or not; it serves any other. */
export const PROXY_REFUSED_HOST = 'refused.invalid';

const TLS_IDENTITY = selfSignedCert();

/** Method, target and, when the request carries a login, its scheme. Never the login itself. */
function describeRequest(request: IncomingMessage): string {
  const scheme = request.headers.authorization?.split(' ')[0];
  const line = `${request.method ?? '?'} ${request.url ?? '?'}`;
  return scheme === undefined ? line : `${line} [${scheme} login]`;
}

/** Every header as sent, in alphabetical order. For a request without a login only. */
function describeHeaders({ headers }: IncomingMessage): string {
  const names = Object.keys(headers).sort((a, b) => a.localeCompare(b));
  return names.map((name) => `${name}: ${String(headers[name])}`).join('; ');
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

/** Start the servers. `site` answers the site's requests; the other two answer 200, but for the host the proxy refuses. */
export async function startParityServers(site: RequestListener, { logHeaders }: { readonly logHeaders: boolean }): Promise<ParityServers> {
  const log: string[] = [];
  const open = new Set<Socket>();
  const answer: RequestListener = (_request, response) => {
    response.writeHead(200).end();
  };

  const siteServer = createServer((request, response) => {
    log.push(logHeaders ? `${describeRequest(request)} {${describeHeaders(request)}}` : describeRequest(request));
    site(request, response);
  });
  const tlsServer = createTlsServer(TLS_IDENTITY, (request, response) => {
    log.push(`tls ${describeRequest(request)}`);
    answer(request, response);
  });
  const proxyServer = createServer((request, response) => {
    log.push(`proxy ${describeRequest(request)}`);
    if (request.url?.startsWith(`http://${PROXY_REFUSED_HOST}/`) === true) {
      response.writeHead(403).end();
      return;
    }
    answer(request, response);
  });
  const servers: Server[] = [siteServer, tlsServer, proxyServer];
  // A tunnel's sockets leave the server's own list, so every socket is tracked here instead.
  for (const server of servers) {
    server.on('connection', (socket: Socket) => {
      open.add(socket);
    });
  }

  const sitePort = await listen(siteServer);
  const tlsPort = await listen(tlsServer);
  const proxyPort = await listen(proxyServer);
  proxyServer.on('connect', (request: IncomingMessage, client: Duplex) => {
    log.push(`proxy ${describeRequest(request)}`);
    client.on('error', () => client.destroy());
    if (request.url?.startsWith(PROXY_REFUSED_HOST) === true) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = connect({ host: '127.0.0.1', port: tlsPort }, () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
  });

  const normalise = (text: string): string =>
    text
      .replaceAll(`127.0.0.1:${String(sitePort)}`, '<site>')
      .replaceAll(`127.0.0.1:${String(tlsPort)}`, '<tls-site>')
      .replaceAll(`127.0.0.1:${String(proxyPort)}`, '<proxy>');
  return {
    at: {
      site: `http://127.0.0.1:${String(sitePort)}`,
      tlsSite: `https://127.0.0.1:${String(tlsPort)}`,
      proxy: `http://127.0.0.1:${String(proxyPort)}`,
    },
    normalise,
    requests: () => log.map((entry) => normalise(entry)),
    close: async () => {
      for (const socket of open) socket.destroy();
      await Promise.all(servers.map(close));
    },
  };
}
