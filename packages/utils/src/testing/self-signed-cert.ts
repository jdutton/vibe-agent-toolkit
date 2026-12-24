/**
 * A self-signed certificate for 127.0.0.1, made in memory: Node can sign but writes no certificate,
 * and a key committed to the repository would be one a scanner reports.
 */

import { generateKeyPairSync, sign } from 'node:crypto';

/** One DER value: its tag, its length and its contents. */
function der(tag: number, ...contents: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(contents);
  const length = body.length < 0x80 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const SEQUENCE = 0x30;
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'));
const sequence = (...contents: readonly Uint8Array[]): Buffer => der(SEQUENCE, ...contents);
const TRUE = der(0x01, Buffer.from([0xff]));

/**
 * A server's key and certificate, in the forms `node:https` takes.
 *
 * @param host - A name it is valid for besides the address; without one it is valid for no name
 */
export function selfSignedCert(host?: string): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaWithSha256 = sequence(oid('2a8648ce3d040302'));
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('127.0.0.1')))));
  const validity = sequence(der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const basicConstraints = sequence(oid('551d13'), TRUE, der(0x04, sequence(TRUE)));
  const validFor = [der(0x87, Buffer.from([127, 0, 0, 1]))];
  if (host !== undefined) validFor.push(der(0x82, Buffer.from(host)));
  const subjectAltName = sequence(oid('551d11'), der(0x04, sequence(...validFor)));
  const toBeSigned = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaWithSha256,
    name,
    validity,
    name,
    publicKey.export({ format: 'der', type: 'spki' }),
    der(0xa3, sequence(basicConstraints, subjectAltName)),
  );
  const signature = der(0x03, Buffer.from([0]), sign('sha256', toBeSigned, privateKey));
  const lines = sequence(toBeSigned, ecdsaWithSha256, signature).toString('base64').match(/.{1,64}/gu) ?? [];
  return {
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    cert: ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join('\n'),
  };
}
