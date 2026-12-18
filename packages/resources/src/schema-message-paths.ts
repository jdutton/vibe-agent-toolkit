/**
 * How a schema load message shows a path: relative to the project root when the
 * path is under it, else `.../<basename>`, so no message carries the operator's
 * home directory or where a hoisted package lives.
 *
 * Pure string logic over every spelling (POSIX, Windows drive and UNC paths,
 * `file:` URLs), the same on every host. Containment is decided at path
 * boundaries, never by a raw substring: `/tmp/project2` is not under `/tmp/proj`.
 * Display only, never a containment decision for access.
 */

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';

/** A path that starts with a Windows drive. */
const DRIVE = /^[a-z]:\//i;

/** A `file:` URL drive path (`/C:/...`), whose leading slash is not part of the Windows path. */
const URL_DRIVE = /^\/[a-z]:\//i;

/** A delimiter between tokens of message text; the split keeps it. */
const DELIMITER = /([\s'"`<>(),;[\]{}=])/;

/** One character that is a delimiter between tokens. */
const DELIMITER_CHAR = /^[\s'"`<>(),;[\]{}=]$/;

/** A `file:` URL, in any case: the scheme, then a path. */
const FILE_SCHEME = /^file:\//i;

/** A character that, just before a root, means the root is inside a longer token. */
const INSIDE_TOKEN = /^[\w.~:/\\-]$/;

/** A character that, just after a root, continues its last segment name: a different directory. */
const SEGMENT_CHAR = /^[\w.~%-]$/;

/** A slash-led token naming a folder and something in it (`/a/b`, or a share `//host/share`), never a lone `/x`. */
const POSIX_PATH_TOKEN = /^\/{1,2}[^/]+\/./;

/** A token that starts with a Windows drive. */
const DRIVE_TOKEN = /^[a-z]:[\\/]/i;

/** `path` forward-slashed with trailing separators dropped (a root `/` stays `/`). */
function trimmed(path: string): string {
  const forward = toForwardSlashAnyPlatform(path);
  let end = forward.length;
  while (end > 1 && forward[end - 1] === '/') end--;
  return forward.slice(0, end);
}

/** Windows paths compare case-insensitively; POSIX paths as written. */
function folder(root: string): (text: string) => string {
  return DRIVE.test(`${root}/`) ? (text) => text.toLowerCase() : (text) => text;
}

/** The last segment of `path`. */
function basenameOf(path: string): string {
  const forward = trimmed(path);
  return forward.slice(forward.lastIndexOf('/') + 1);
}

/** Roots longest first, so a root nested in another (a linked spelling) is tried first. */
function longestFirst(roots: readonly string[]): string[] {
  return roots.map((root) => trimmed(root)).toSorted((a, b) => b.length - a.length);
}

/**
 * `path` as a message shows it: `.` for a root, relative (forward-slashed) under
 * one, and `.../<basename>` anywhere else.
 *
 * @param roots - Every spelling of the project root (as written, and its real path)
 */
export function showPath(path: string, roots: readonly string[]): string {
  const file = trimmed(path);
  for (const root of longestFirst(roots)) {
    const fold = folder(root);
    if (fold(file) === fold(root)) return '.';
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (fold(file).startsWith(fold(prefix))) return file.slice(prefix.length);
  }
  return `.../${basenameOf(file)}`;
}

/** The local path a `file:` URL (`file:/x`, `file:///x`, `file://localhost/x`) names, or undefined when it names a host or does not decode. */
function filePathOf(location: string): string | undefined {
  const rest = location.slice('file:'.length);
  let encoded: string;
  if (!rest.startsWith('//')) encoded = rest;
  else if (rest.startsWith('///') && !rest.startsWith('////')) encoded = rest.slice(2);
  else if (rest.slice(2).toLowerCase().startsWith('localhost/')) encoded = rest.slice(2 + 'localhost'.length);
  else return undefined;
  if (!encoded.startsWith('/')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded.split('?', 1)[0] ?? '');
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  return URL_DRIVE.test(decoded) ? decoded.slice(1) : decoded;
}

/** A `file:` URL as a message shows it, its fragment kept. */
function showFileUrl(url: string, roots: readonly string[]): string {
  const hash = url.indexOf('#');
  const location = hash === -1 ? url : url.slice(0, hash);
  const fragment = hash === -1 ? '' : url.slice(hash);
  const path = filePathOf(location);
  const shown = path === undefined ? `.../${basenameOf(location)}` : showPath(path, roots);
  return shown + fragment;
}

/** Whether `char` (one character, or '' past either end) is a delimiter or nothing. */
function endsToken(char: string): boolean {
  return char === '' || DELIMITER_CHAR.test(char);
}

/** Where the token of `text` running from `start` ends. */
function tokenEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && !endsToken(text[end] ?? '')) end++;
  return end;
}

/**
 * Every spelling of `root` in `text` at a path boundary, with the rest of its
 * token, replaced by what `show` makes of the path below it (`''` for the root itself).
 */
function replaceRoot(text: string, root: string, show: (below: string) => string): string {
  if (root === '/') return text;
  const forward = toForwardSlashAnyPlatform(text);
  const fold = folder(root);
  const folded = fold(forward);
  // Folding case never moves an index for a path a drive root can match; if it would, match as written.
  const haystack = folded.length === forward.length ? folded : forward;
  const needle = fold(root);
  let out = '';
  let copied = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : (forward[at - 1] ?? '');
    const end = at + needle.length;
    const after = forward[end] ?? '';
    const atBoundary = !INSIDE_TOKEN.test(before) && (after === '/' || !SEGMENT_CHAR.test(after));
    if (!atBoundary || at < copied) continue;
    const tailEnd = after === '/' ? tokenEnd(forward, end + 1) : end;
    const tail = after === '/' ? forward.slice(end + 1, tailEnd) : '';
    out += text.slice(copied, at) + show(tail);
    copied = tailEnd;
  }
  return out + text.slice(copied);
}

/**
 * One token of message text as a message shows it: an absolute path or `file:` URL by {@link showPath}, else as is.
 *
 * A POSIX token is a path only when it names a folder and something in it
 * (`/a/b`): a lone `/x` reveals no folder, and is what a quoted regular
 * expression such as `/(/u` splits into.
 */
function showToken(token: string, roots: readonly string[]): string {
  if (FILE_SCHEME.test(token)) return showFileUrl(token, roots);
  const absolute = POSIX_PATH_TOKEN.test(token) || token.startsWith('\\\\') || DRIVE_TOKEN.test(token);
  if (!absolute) return token;
  let end = token.length;
  while (end > 0 && (token[end - 1] === '.' || token[end - 1] === ':')) end--;
  return showPath(token.slice(0, end), roots) + token.slice(end);
}

/**
 * User-visible text with every absolute path and `file:` URL shown by
 * {@link showPath}: the one sanitizer every schema load message's detail
 * passes through. The reference text a user wrote is never passed in.
 *
 * A path is a token of the text, ended by a delimiter such as a space, so a
 * path whose folders hold a space is matched whole only under a folder named
 * in `roots` or `folders`; any other such path loses only the part before its
 * last space.
 *
 * @param roots - Every spelling of the project root (as written, and its real path)
 * @param folders - Absolute folders outside the root a path in the text may sit under (the home directory, folders the caller produced paths in), shown as `.../<basename>`
 */
export function sanitizePaths(text: string, roots: readonly string[], folders: readonly string[]): string {
  let rooted = text;
  for (const root of longestFirst(roots)) rooted = replaceRoot(rooted, root, (below) => (below === '' ? '.' : below));
  for (const folder of longestFirst(folders)) rooted = replaceRoot(rooted, folder, (below) => `.../${basenameOf(below === '' ? folder : below)}`);
  return rooted
    .split(DELIMITER)
    .map((token) => showToken(token, roots))
    .join('');
}
