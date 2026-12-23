import { describe, expect, it } from 'vitest';

import { hideUrlSecrets, shownUrl } from '../../src/skill-source/shown-url.js';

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
  ])('leaves a url with no secret as it was written: %s', (url) => {
    expect(shownUrl(url)).toBe(url);
  });

  it.each([
    ['a token', 'https://s3cret@host.example/team/repo.git', REPO],
    ['a user and a password', 'https://operator:s3cret@host.example/team/repo.git#main:skills/a', `${REPO}#main:skills/a`],
    ['a password with an @', 'https://operator:s3@cret@host.example/team/repo.git', REPO],
    ['a password with a quote', `https://operator:s3'cret@host.example/team/repo.git`, REPO],
    ['a scheme in capitals', 'HTTPS://s3cret@host.example/skill.zip', 'HTTPS://host.example/skill.zip'],
    ['an ssh password, but not the ssh user', 'ssh://git:s3cret@host.example/team/repo.git', 'ssh://git@host.example/team/repo.git'],
    ['a query', 'https://host.example/skill.zip?sig=s3cret&s3cret', 'https://host.example/skill.zip?***'],
    ['a query before a fragment', 'https://host.example/get?t=s3cret&f=repo.git#main', 'https://host.example/get?***#main'],
  ])('hides %s', (_what, url, shown) => {
    expect(shownUrl(url)).toBe(shown);
  });

  // Where such a login ends is a guess, so nothing of the url is shown.
  it.each([
    'https://operator:s3cret#more@host.example/repo.git',
    'https://operator:s3cret/more@host.example/repo.git',
    'https://operator:s3cret?more@host.example/repo.git',
    'https:///s3cret@host.example/repo.git',
    'https:/operator:s3cret@host.example/skill.zip',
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

  it("hides the source's own query wherever it is written", () => {
    expect(hideUrlSecrets('asked /get?t=s3cret&f=r.git/info/refs', 'https://host.example/get?t=s3cret&f=r.git')).toBe('asked /get?***/info/refs');
  });

  it('leaves text with no secret alone', () => {
    const text = `Cloning ${REPO}? a?b git@host.example:x`;
    expect(hideUrlSecrets(text, REPO)).toBe(text);
  });
});
