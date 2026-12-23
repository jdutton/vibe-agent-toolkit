/**
 * A URL a person gave VAT, as VAT shows it. The URL as written is for the request alone: a message,
 * an identity, a cache key, a file name and every file VAT writes hold what {@link shownUrl} or
 * {@link hideUrlSecrets} returns.
 */

/** Stands for a URL that looks to hold a login {@link shownUrl} cannot place. */
export const URL_NOT_SHOWN = '(a url that may hold a login, so it is not shown)';

/** What stands for the query of an http(s) URL. */
const QUERY_NOT_SHOWN = '?***';

/** A URL's `user:password@`. No scheme name before it: matching one would be slow on a long text. */
const LOGIN = /(?<!ssh):\/\/[^\s/?#]*@/gi;

/** The password of an `ssh://` URL. Its user (`git@`) is part of the address and no secret. */
const SSH_PASSWORD = /(?<=ssh):\/\/([^\s/?#:@]*):[^\s/?#]*@/gi;

/** The login of an http(s) URL that was resolved as a path, which leaves one slash after its scheme. */
const LOGIN_IN_PATH = /(?<=https?):\/[^\s/?#]+@/gi;

/** An http(s) URL: what comes before its query, and the query. */
const HTTP_QUERY = /^(https?:[^?#]*)(\?[^#]*)/i;

/** An http(s) URL with no path before a `?` or `#`, and an `@` after it: a password cut in two. */
const CUT_LOGIN = /^https?:\/\/[^/?#]*[?#][^@]*@/i;

/** An http(s) URL in a text, one slash or two after its scheme, with whatever punctuation follows it. */
const HTTP_URL_IN_TEXT = /https?:\/[^\s"]*/gi;

/** What a sentence may write straight after a URL. */
const AFTER_A_URL = new Set(["'", '`', ')', ']', '>', '.', ',', ':', ';']);

const hideLogins = (text: string): string =>
  text.replaceAll(LOGIN, '://').replaceAll(SSH_PASSWORD, '://$1@').replaceAll(LOGIN_IN_PATH, ':/');

function shownHttpUrl(url: string): string {
  const shown = hideLogins(url).replace(HTTP_QUERY, `$1${QUERY_NOT_SHOWN}`);
  const parsed = URL.parse(shown);
  const unplaced = parsed === null ? url.includes('@') : parsed.username !== '' || parsed.password !== '';
  return unplaced || CUT_LOGIN.test(url) ? URL_NOT_SHOWN : shown;
}

/**
 * One URL with its secrets hidden: a login is removed, and the query of an http(s) URL becomes
 * `?***`, whole, since nothing says which of its values is a signature. An ssh user (`git@`) stays.
 * Anything else comes back as it was written, so what holds no secret keeps its name. An http(s) URL
 * whose login cannot be placed, such as `https://user:p#ss@host/`, comes back as {@link URL_NOT_SHOWN}.
 *
 * @param url - The URL, with or without what named it (`url:https://...`, `name=url:https://...`)
 */
export function shownUrl(url: string): string {
  const http = url.search(/https?:/i);
  if (http === -1) return hideLogins(url);
  return hideLogins(url.slice(0, http)) + shownHttpUrl(url.slice(http));
}

/** One {@link HTTP_URL_IN_TEXT} without its query. The punctuation after the URL is the text's, and stays. */
function withoutQuery(url: string): string {
  const query = url.indexOf('?');
  const fragment = url.indexOf('#');
  if (query === -1 || (fragment !== -1 && fragment < query)) return url;
  let end = fragment === -1 ? url.length : fragment;
  while (AFTER_A_URL.has(url.charAt(end - 1))) end -= 1;
  return end <= query + 1 ? url : url.slice(0, query) + QUERY_NOT_SHOWN + url.slice(end);
}

/**
 * Text that may quote URLs, with the login of each and the query of each http(s) one hidden: git
 * also names the URL its own config or a server's redirect sent it to, and a URL given where a path
 * belongs is quoted as the path it resolved to.
 *
 * @param text - What git, the OS or VAT said
 * @param known - URLs the text may quote. Each is hidden exactly, in the text's own spelling a guess
 */
export function hideUrlSecrets(text: string, ...known: readonly string[]): string {
  let named = text;
  for (const url of known) {
    if (url === '') continue;
    named = named.replaceAll(url, () => shownUrl(url));
    const query = HTTP_QUERY.exec(url)?.[2];
    if (query !== undefined && query !== '?') named = named.replaceAll(query, QUERY_NOT_SHOWN);
  }
  return hideLogins(named).replaceAll(HTTP_URL_IN_TEXT, withoutQuery);
}
