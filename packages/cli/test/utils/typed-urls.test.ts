import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../../src/utils/logger.js';
import { hideTypedUrlSecrets } from '../../src/utils/typed-urls.js';

const ARGV = process.argv;
const SECRET = /s3cret|s3user|more/;

/** Stand in for a `vat` started with `args`. */
function typed(...args: readonly string[]): void {
  process.argv = ['node', 'vat', ...args];
}

/** What resolving `url` for a path under a working directory makes of it, on POSIX and on Windows. */
function asPaths(url: string): readonly string[] {
  const resolved = url.replaceAll(/\/{2,}/g, '/');
  const path = `/work/${resolved}`;
  return [path, `C:${path.replaceAll('/', '\\')}`];
}

afterEach(() => {
  process.argv = ARGV;
});

describe('hideTypedUrlSecrets', () => {
  it.each([
    ['a login', 'https://s3user:s3cret@host.invalid/a.zip'],
    ['a signature', 'https://host.invalid/a.zip?sig=s3cret'],
    ['a login and a signature with a slash', 'https://s3user:s3cret@host.invalid/a.zip?sig=s3//cret/s3cret'],
    ['a scheme in capitals', 'HTTPS://s3user:s3cret@host.invalid/a.zip?sig=s3cret'],
    ['no slash after the scheme', 'https:s3user:s3cret@host.invalid/a.zip'],
    ['backslashes after the scheme', String.raw`https:\\s3user:s3cret@host.invalid/a.zip`],
    ['a # in the password', 'https://s3user:s3cret#more@host.invalid/team/repo.git'],
    ['a ? in the password', 'https://s3user:s3cret?more@host.invalid/team/repo.git'],
    ['a / in the password', 'https://s3user:s3cret/more@host.invalid/team/repo.git'],
    ['a backslash in the login', String.raw`https://more\s3user:s3cret@host.invalid/a.zip`],
  ])('hides %s, as typed and as a path', (_what, url) => {
    for (const arg of [url, `url:${url}`, `dep=url:${url}`, `--with=dep=url:${url}`]) {
      typed('skill', 'test', 'run', arg);
      for (const said of [arg, url, ...asPaths(url)]) {
        expect(hideTypedUrlSecrets(`no '${said}' here`), said).not.toMatch(SECRET);
      }
    }
  });
});

describe('the logger', () => {
  let written: string[];

  beforeEach(() => {
    written = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => written.push(String(chunk)) > 0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['info', 'warn', 'error', 'debug'] as const)('%s hides the secrets of a typed url', (level) => {
    typed('resources', 'validate', 'https://s3user:s3cret#more@host.invalid/a?sig=s3cret');
    createLogger({ debug: true })[level]('at /work/https:/s3user:s3cret#more@host.invalid/a?sig=s3cret');

    expect(written).toHaveLength(1);
    expect(written[0]).toContain('at /work/');
    expect(written[0]).not.toMatch(SECRET);
  });

  it('leaves a url of the project as the author wrote it when none was typed', () => {
    typed('resources', 'validate', 'docs');
    createLogger().error('broken: https://host.invalid/page?tab=readme');

    expect(written).toEqual(['broken: https://host.invalid/page?tab=readme\n']);
  });
});
