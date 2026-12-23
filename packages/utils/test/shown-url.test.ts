import { describe, expect, it } from 'vitest';

import { hideUrlSecrets, shownUrl } from '../src/shown-url.js';

const REPO = 'https://host.example/team/repo.git';

describe('shownUrl', () => {
  it.each([
    REPO,
    `${REPO}#v1.2:skills/a`,
    'https://host.example/@scope/skill@1.0.0.zip',
    'https://host.example:8443/team/repo.git#@scope/pkg@1.0.0',
    'http://127.0.0.1:80/skill.zip',
    'git@host.example:team/repo.git#main',
    'ssh://git@host.example/team/repo.git',
    'file:///srv/@team/what?.git',
    'team/repo',
    'origin',
    'not a url',
    '',
    `url:${REPO}`,
    'npm:@scope/skill@1.0.0',
    'C:/work/@scope/skill@1.0.0',
  ])('leaves text with no secret as it was written: %s', (url) => {
    expect(shownUrl(url)).toBe(url);
  });

  it.each([
    ['a token', 'https://s3cret@host.example/team/repo.git', REPO],
    ['a user and a password', 'https://operator:s3cret@host.example/team/repo.git#main:skills/a', `${REPO}#main:skills/a`],
    ['a login before a port', 'https://operator:s3cret@host.example:8443/repo.git', 'https://host.example:8443/repo.git'],
    ['a password with an @', 'https://operator:s3@cret@host.example/team/repo.git', REPO],
    ['a password with a quote', `https://operator:s3'cret@host.example/team/repo.git`, REPO],
    ['a scheme in capitals', 'HTTPS://s3cret@host.example/skill.zip', 'HTTPS://host.example/skill.zip'],
    ['a login of another scheme', 'git://s3cret@host.example/repo.git', 'git://host.example/repo.git'],
    ['an ssh password, but not the ssh user', 'ssh://git:s3cret@host.example/team/repo.git', 'ssh://git@host.example/team/repo.git'],
    ['a login after one slash', 'https:/operator:s3cret@host.example/skill.zip', 'https:/host.example/skill.zip'],
    ['a query', 'https://host.example/skill.zip?sig=s3cret&s3cret', 'https://host.example/skill.zip?***'],
    ['a query before a fragment', 'https://host.example/get?t=s3cret&f=repo.git#main', 'https://host.example/get?***#main'],
    ['both, after what names the url', 'dep=url:https://s3cret@host.example/a.zip?sig=s3cret', 'dep=url:https://host.example/a.zip?***'],
  ])('hides %s', (_what, url, shown) => {
    expect(shownUrl(url)).toBe(shown);
  });

  // Where such a login ends is a guess, so nothing of the url is shown.
  it.each([
    'https://operator:s3cret#more@host.example/repo.git',
    'https://operator:s3cret/more@host.example/repo.git',
    'https://operator:s3cret?more@host.example/repo.git',
    'https:///s3cret@host.example/repo.git',
    'url:https://operator:s3cret#more@host.example/repo.git',
  ])('shows nothing of a url whose login it cannot place: %s', (url) => {
    expect(shownUrl(url)).not.toMatch(/s3cret|operator|more|host/);
  });
});

describe('hideUrlSecrets', () => {
  it('hides the login of any url in the text, however it is spelled there', () => {
    const text = "fatal: unable to access 'https://s3%63ret@host.example/team/repo.git/': no\nsee https://other:s3cret@mirror.example/x";
    expect(hideUrlSecrets(text, 'https://s3cret@host.example/team/repo.git')).toBe(
      "fatal: unable to access 'https://host.example/team/repo.git/': no\nsee https://mirror.example/x",
    );
  });

  it('hides the query of any http(s) url in the text, and keeps the punctuation after it', () => {
    expect(hideUrlSecrets("no 'https://host.example/a.zip?sig=s3cret' (at https://host.example/b?t=s3cret).")).toBe(
      "no 'https://host.example/a.zip?***' (at https://host.example/b?***).",
    );
  });

  // Resolving a url as a path leaves one slash after its scheme.
  it('hides both in a url that was resolved as a path', () => {
    expect(hideUrlSecrets('no path /work/https:/operator:s3cret@host.example/a.zip?sig=s3cret')).toBe(
      'no path /work/https:/host.example/a.zip?***',
    );
  });

  it("hides a named url's own query wherever it is written", () => {
    expect(hideUrlSecrets('asked /get?t=s3cret&f=r.git/info/refs', 'https://host.example/get?t=s3cret&f=r.git')).toBe('asked /get?***/info/refs');
  });

  it.each([
    `Cloning ${REPO}? a?b git@host.example:x`,
    'no path C:/work/@scope/skill@1.0.0',
    'no path /srv/https:/docs/@scope/a.md',
    'mail someone@host.example',
    '',
  ])('leaves text with no secret alone: %s', (text) => {
    expect(hideUrlSecrets(text, REPO, '')).toBe(text);
  });

  it('takes time in proportion to the text', () => {
    const length = 200_000;
    const hostile = ['://', 'https:/', 'https://a?', 'https://a?).', 'ssh://a:'].map((part) => part.repeat(length / part.length));
    for (const text of hostile) expect(typeof hideUrlSecrets(text)).toBe('string');
  });
});
