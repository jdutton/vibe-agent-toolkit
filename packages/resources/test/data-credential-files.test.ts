import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';

import { ALLOWLISTED_CREDENTIAL_KINDS_PROSE, credentialFileOf, isNpmSettings, REFUSED_CREDENTIAL_KINDS_PROSE } from '../src/projection/data-credential-files.js';
import type { RootRow } from '../src/schemas/projection-resources.js';

import { rootAt } from './helpers/run-root.js';

const named = (path: string, root = '/repo', typed = root): boolean => credentialFileOf({ root: rootAt(root, { typed }), path }) !== undefined;

describe('the one list of credential files', () => {
  it('knows keys, certificates and settings that hold secrets by name, at any depth and in any case', () => {
    const missed = [
      'Deep/ID_RSA', 'id_dsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk',
      'a.pem', 'a.key', 'AuthKey.p8', 'a.p12', 'a.pfx', 'c.der', 's.gpg', 'a.jks', 'e.keystore', 'k.PPK', 'a.crt', 'a.cer',
      '.env', '.env.local', '.env.example', 'prod.env', '.envrc', '.htpasswd', '.dockercfg',
      'kubeconfig', 'kubeconfig.yaml', 'kubeconfig.yml', 'prod.kubeconfig', 'x/application_default_credentials.json',
      'a.tfvars', 'a.tfvars.json', 'terraform.tfstate', 'terraform.tfstate.backup',
      '.npmrc', 'a/.NPMRC', '.yarnrc.yml', '.yarnrc.yaml',
    ].filter((path) => !named(path));
    expect(missed).toEqual([]);
    // A collection claims it by the same rule.
    expect(isNpmSettings('a/.NPMRC')).toBe(true);
  });

  it('answers as each glob of the list does by itself, whatever stands for its stars and wherever the file lies', () => {
    const globs = [REFUSED_CREDENTIAL_KINDS_PROSE, ALLOWLISTED_CREDENTIAL_KINDS_PROSE].flatMap((prose) => prose.replaceAll('`', '').split(', '));
    const oracle = globs.map((glob) => picomatch(`**/${glob}`, { dot: true, nocase: true }));
    const names = globs.flatMap((glob) => ['', 'x', '.x', 'x.y', 'x/y', 'a b', '{a,b}', '(a)'].map((star) => glob.replaceAll(/\*+/g, star)));
    const paths = names.flatMap((name) => [name, `a/${name}`, `.a/b.c/${name}`, `${name}x`, `x${name}`, `${name}/x`, name.toUpperCase()]);
    const listed = (path: string): boolean => oracle.some((matches) => matches(`/repo/${path}`));
    expect(paths.filter((path) => named(path) !== listed(path))).toEqual([]);
    expect(globs).not.toEqual([]);
    expect(globs.filter((_, at) => !paths.some((path) => oracle[at]?.(`/repo/${path}`)))).toEqual([]);
  });

  it('leaves source files with a like name alone', () => {
    const caught = ['src/id_mapping.ts', 'src/env.ts', 'src/key.ts', 'id_rsa.md', 'docs/kubeconfig.md', 'environment.json']
      .filter((path) => named(path));
    expect(caught).toEqual([]);
  });

  it('judges a file by its absolute path, the root of a disk included', () => {
    const roots = ['/', '/a/b', '//host/share', '/a\nb', '/a\r\nb/c', '/a\u2028b', '/a\u2029b/c'];
    expect(roots.filter((root) => !named('.env', root) || named('src/env.ts', root))).toEqual([]);
    expect([named('gh/hosts.yml', '/home/u/.config'), named('hosts.yml', '/home/u/.config/gh'), named('gh/hosts.yml', '/home/u/config')]).toEqual([true, true, false]);
  });

  it('judges both the path the user typed and the real one: a link hides the folder that says so in either', () => {
    const [plain, docker] = ['/home/u/project', '/home/u/.docker'];
    expect([named('config.json', docker, plain), named('config.json', plain, docker), named('config.json', plain, plain)]).toEqual([true, true, false]);
  });

  it('takes a run\'s root alone: neither a string nor the path of a stored row compiles', () => {
    const row: RootRow = { id: 'r', path: '/repo' };
    // @ts-expect-error a string says nothing of the other spelling
    expect(() => credentialFileOf({ root: '/repo', path: 'a.pem' })).toThrow();
    // @ts-expect-error a stored row holds the real path alone
    expect(() => credentialFileOf({ root: row, path: 'a.pem' })).toThrow();
    // @ts-expect-error a path no one settled
    expect(credentialFileOf({ root: { real: row.path, typed: row.path }, path: 'a.pem' })).toBeDefined();
  });

  it('refuses to judge a file whose root is not absolute', () => {
    expect(() => named('config.json', '.docker')).toThrow('is not absolute');
    expect(() => named('config.json', '/repo', '.docker')).toThrow('is not absolute');
  });
});
