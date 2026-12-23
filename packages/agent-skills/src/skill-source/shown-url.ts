/**
 * A skill source's url as VAT shows it. The url itself goes to the request and nowhere else: a
 * message, an identity, a cache key and every file VAT writes hold what {@link shownUrl} returns.
 */

/** Stands for a url that looks to hold a login {@link shownUrl} cannot place. */
export const URL_NOT_SHOWN = '(a url that may hold a login, so it is not shown)';

/** A url's `user:password@`. No scheme name before it: matching one would be slow on a long text. */
const LOGIN = /(?<!ssh):\/\/[^\s/?#]*@/gi;

/** The password of an `ssh://` url. Its user (`git@`) is part of the address and no secret. */
const SSH_PASSWORD = /(?<=ssh):\/\/([^\s/?#:@]*):[^\s/?#]*@/gi;

/** An http(s) url: what comes before its query, and the query. */
const HTTP_QUERY = /^(\s*https?:[^?#]*)(\?[^#]*)/i;

/** An http(s) url with no path before a `?` or `#`, and an `@` after it: a password cut in two. */
const CUT_LOGIN = /^\s*https?:\/\/[^/?#]*[?#][^@]*@/i;

const hideLogins = (text: string): string => text.replaceAll(LOGIN, '://').replaceAll(SSH_PASSWORD, '://$1@');

/**
 * `url` with its secrets hidden: a login is removed, and the query of an http(s) url becomes `?***`,
 * whole, since nothing says which of its values is a signature. Any other url comes back as it was
 * written, so a source with no secret keeps its name. One whose login cannot be placed, such as
 * `https://user:p#ss@host/`, comes back as {@link URL_NOT_SHOWN}.
 */
export function shownUrl(url: string): string {
  const shown = hideLogins(url).replace(HTTP_QUERY, '$1?***');
  if (!/^\s*https?:/i.test(url)) return shown;
  const parsed = URL.parse(shown);
  const unplaced = parsed === null ? url.includes('@') : parsed.username !== '' || parsed.password !== '';
  return unplaced || CUT_LOGIN.test(url) ? URL_NOT_SHOWN : shown;
}

/**
 * `text` that may quote `url`, with the secrets of `url` hidden, and the login of any other url in
 * it: git also names the url its own config or a server's redirect sent it to.
 */
export function hideUrlSecrets(text: string, url: string): string {
  const query = HTTP_QUERY.exec(url)?.[2];
  const named = text.replaceAll(url, () => shownUrl(url));
  return hideLogins(query === undefined ? named : named.replaceAll(query, '?***'));
}
