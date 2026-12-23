/**
 * A URL a person gave VAT, as a message, an identity, a cache key or a file name shows it: without
 * its login or its query. The URL as written is for the request.
 */

/** Stands for a URL {@link loginCannotBePlaced} is true of. */
const URL_NOT_SHOWN = '(a url that may hold a login, so it is not shown)';

/** What stands for the query of an http(s) URL. */
const QUERY_NOT_SHOWN = '?***';

/** A URL's `user:password@`. No scheme name before it: matching one would be slow on a long text. */
const LOGIN = /(?<!ssh):\/\/[^\s/?#]*@/gi;

/** The password of an `ssh://` URL. Its user (`git@`) is part of the address and no secret. */
const SSH_PASSWORD = /(?<=ssh):\/\/([^\s/?#:@]*):[^\s/?#]*@/gi;

/**
 * An http(s) URL up to the end of its host, however its slashes are written: a URL parser takes none,
 * one or many, and either way round, and resolving a URL as a path leaves one. After a backslash the
 * next backslash ends the host, as in the path Windows makes of a URL; after a slash a backslash is
 * part of the login (`corp\user`). It matches with or without a login, so a long text is read once.
 */
const HTTP_HOST = /(https?:)(\\+[^\s/\\?#]*|\/*[^\s/?#]*)/gi;

/** An http(s) URL: what comes before its query, and the query. */
const HTTP_QUERY = /^(https?:[^?#]*)(\?[^#]*)/i;

/** An http(s) URL with no path before a `?` or `#`, and an `@` after it: a password cut in two. */
const CUT_LOGIN = /^https?:(?:\\+[^/\\?#]*|\/*[^/?#]*)[?#][^@]*@/i;

/** An http(s) URL in a text, with whatever punctuation follows it. */
const HTTP_URL_IN_TEXT = /https?:[^\s"]*/gi;

/** What a sentence may write straight after a URL. */
const AFTER_A_URL = new Set(["'", '`', ')', ']', '>', '.', ',', ':', ';']);

/** One {@link HTTP_HOST} without its login. */
function withoutLogin(url: string, scheme: string, rest: string): string {
  const at = rest.lastIndexOf('@');
  return at === -1 ? url : scheme + rest.slice(0, rest.search(/[^/\\]/)) + rest.slice(at + 1);
}

const hideLogins = (text: string): string =>
  text.replaceAll(HTTP_HOST, withoutLogin).replaceAll(LOGIN, '://').replaceAll(SSH_PASSWORD, '://$1@');

/** Where the http(s) URL in `url` starts, after what named it; -1 when there is none. */
const httpStart = (url: string): number => url.search(/https?:/i);

/**
 * Whether `url` is an http(s) URL that looks to hold a login nothing can tell from the rest of it,
 * such as `https://user:p#ss@host/`: {@link shownUrl} shows nothing of it, and no one can use it. So is
 * one whose host depends on who reads it: of `https://corp\user:pw@host/` a URL parser asks `corp`,
 * with the password in the path, where git and whoever typed it mean `host`.
 *
 * What cannot be told apart, and is taken for a path with an `@` in it: a login with a `/` whose first
 * part reads as a host (`https://user/pw@host/`), and `https:\corp\user:pw@host\`, which Windows makes
 * of a login with a backslash. A caller that knows the URL as typed names it to {@link hideUrlSecrets}.
 *
 * @param url - The URL, with or without what named it (`url:https://...`)
 */
export function loginCannotBePlaced(url: string): boolean {
  const start = httpStart(url);
  if (start === -1) return false;
  const http = url.slice(start);
  if (CUT_LOGIN.test(http)) return true;
  const shown = URL.parse(hideLogins(http));
  if (shown === null) return http.includes('@');
  return shown.username !== '' || shown.password !== '' || URL.parse(http)?.host !== shown.host;
}

/**
 * One URL with its secrets hidden: a login is removed, and the query of an http(s) URL becomes
 * `?***`, whole, since nothing says which of its values is a signature. An ssh user (`git@`) stays.
 * Anything else comes back as it was written, so what holds no secret keeps its name. An http(s) URL
 * whose login cannot be placed ({@link loginCannotBePlaced}) is replaced by a sentence that says so.
 *
 * @param url - The URL, with or without what named it (`url:https://...`, `name=url:https://...`)
 */
export function shownUrl(url: string): string {
  const start = httpStart(url);
  if (start === -1) return hideLogins(url);
  const http = loginCannotBePlaced(url) ? URL_NOT_SHOWN : hideLogins(url.slice(start)).replace(HTTP_QUERY, `$1${QUERY_NOT_SHOWN}`);
  return hideLogins(url.slice(0, start)) + http;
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

/** How a text may spell a URL: as given, or as resolving it for a path does, on Windows with backslashes. */
const asGiven = (url: string): string => url;
const asPath = (url: string): string => url.replaceAll(/\/{2,}/g, '/').replace(/\/$/, '');
const asWindowsPath = (url: string): string => asPath(url).replaceAll('/', '\\');

/**
 * Text that may quote URLs, with the login of each and the query of each http(s) one hidden: git
 * also names the URL its own config or a server's redirect sent it to, and a URL given where a path
 * belongs is quoted as the path it resolved to.
 *
 * @param text - What git, the OS or VAT said
 * @param known - The URLs the text may quote, as given; `[]` says the caller knows of none. Only a
 *   named URL is hidden when its login cannot be placed; the others are found in the text by their look
 */
export function hideUrlSecrets(text: string, known: readonly string[]): string {
  let named = text;
  for (const url of known) {
    const shown = shownUrl(url);
    if (shown === url) continue;
    for (const spelled of [asGiven, asPath, asWindowsPath]) named = named.replaceAll(spelled(url), () => spelled(shown));
    const query = HTTP_QUERY.exec(url)?.[2];
    if (query !== undefined && query !== '?') named = named.replaceAll(query, QUERY_NOT_SHOWN);
  }
  return hideLogins(named).replaceAll(HTTP_URL_IN_TEXT, withoutQuery);
}
