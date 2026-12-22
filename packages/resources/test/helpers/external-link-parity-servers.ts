/**
 * The three servers a parity row can reach, all on 127.0.0.1 with ephemeral ports: a site, a TLS
 * site whose certificate nobody trusts, and a proxy. Together they keep one log, in arrival order.
 */

import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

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

/** The host name the proxy refuses a tunnel to; it opens one to the TLS site for any other. */
export const TUNNEL_REFUSED_HOST = 'refused.invalid';

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? Buffer.from([body.length]) : Buffer.from([0x82, body.length >> 8, body.length % 0x1_00]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

/**
 * A self-signed certificate, built here because Node has no call that makes one and a committed
 * private key is a finding in every secret scanner.
 */
function selfSignedCertificate(): { key: string; cert: string } {
  const SEQUENCE = 0x30;
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaWithSha256 = der(SEQUENCE, Buffer.from('06082a8648ce3d040302', 'hex'));
  const commonName = der(SEQUENCE, Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from('untrusted')));
  const name = der(SEQUENCE, der(0x31, commonName));
  const validity = der(SEQUENCE, der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('490101000000Z')));
  const serial = der(0x02, Buffer.from([1]));
  const subjectKey = publicKey.export({ type: 'spki', format: 'der' });
  const body = der(SEQUENCE, serial, ecdsaWithSha256, name, validity, name, subjectKey);
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey));
  const certificate = der(SEQUENCE, body, ecdsaWithSha256, signature);
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64')}\n-----END CERTIFICATE-----\n`,
  };
}

const TLS_IDENTITY = selfSignedCertificate();

/** Method, target and, when the request carries a login, its scheme. Never the login itself. */
function describeRequest(request: IncomingMessage): string {
  const scheme = request.headers.authorization?.split(' ')[0];
  const line = `${request.method ?? '?'} ${request.url ?? '?'}`;
  return scheme === undefined ? line : `${line} [${scheme} login]`;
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

/** Start the servers. `site` answers the site's requests; the other two only ever answer 200. */
export async function startParityServers(site: RequestListener): Promise<ParityServers> {
  const log: string[] = [];
  const open = new Set<Socket>();
  const answer: RequestListener = (_request, response) => {
    response.writeHead(200).end();
  };

  const siteServer = createServer((request, response) => {
    log.push(describeRequest(request));
    site(request, response);
  });
  const tlsServer = createTlsServer(TLS_IDENTITY, (request, response) => {
    log.push(`tls ${describeRequest(request)}`);
    answer(request, response);
  });
  const proxyServer = createServer((request, response) => {
    log.push(`proxy ${describeRequest(request)}`);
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
    if (request.url?.startsWith(TUNNEL_REFUSED_HOST) === true) {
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
