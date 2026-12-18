/**
 * Every path in a schema load message is shown relative to the project root
 * when it is under it, and as `.../<basename>` when it is not, so no message
 * carries the operator's home directory. Pure string logic: every spelling
 * (POSIX, Windows, file URLs) is tested on every host.
 */
import { describe, expect, it } from 'vitest';

import { sanitizePaths, showPath } from '../src/schema-message-paths.js';

const POSIX_ROOT = ['/tmp/proj'];
const LINKED_ROOT = ['/var/t/proj', '/private/var/t/proj'];
const WINDOWS_ROOT = ['C:/proj'];

describe('showPath', () => {
  it.each([
    ['the root itself', POSIX_ROOT, '/tmp/proj', '.'],
    ['a file under the root', POSIX_ROOT, '/tmp/proj/a/b.json', 'a/b.json'],
    ['a sibling directory sharing the root as a prefix', POSIX_ROOT, '/tmp/project2/x.json', '.../x.json'],
    ['a file outside the root', POSIX_ROOT, '/Users/me/node_modules/p/package.json', '.../package.json'],
    ['the real spelling of a linked root', LINKED_ROOT, '/private/var/t/proj/a.json', 'a.json'],
    ['the written spelling of a linked root', LINKED_ROOT, '/var/t/proj/a.json', 'a.json'],
    ['a backslash spelling under a Windows root', WINDOWS_ROOT, String.raw`C:\proj\a\b.json`, 'a/b.json'],
    ['another case of a Windows drive', WINDOWS_ROOT, String.raw`c:\proj\a.json`, 'a.json'],
    ['another Windows drive', WINDOWS_ROOT, String.raw`D:\proj\a.json`, '.../a.json'],
  ])('shows %s', (_label, roots, path, shown) => {
    expect(showPath(path, roots)).toBe(shown);
  });
});

describe('sanitizePaths', () => {
  it.each([
    ['a path under the root', POSIX_ROOT, "open '/tmp/proj/locked/t.json'", "open 'locked/t.json'"],
    ['the root as a directory', POSIX_ROOT, 'run install in /tmp/proj', 'run install in .'],
    ['a sibling-prefix directory, never as a mangled root', POSIX_ROOT, 'at /tmp/project2/x.json', 'at .../x.json'],
    ['a hoisted package file outside the root', POSIX_ROOT, "points to '/Users/me/node_modules/p/dist/s.json', but", "points to '.../s.json', but"],
    ['the real spelling of a linked root', LINKED_ROOT, 'at /private/var/t/proj/a.json', 'at a.json'],
    ['a root whose name holds a space', ['/tmp/my proj'], "open '/tmp/my proj/a.json'", "open 'a.json'"],
    ['a backslash spelling under a Windows root', WINDOWS_ROOT, String.raw`open 'C:\proj\a\b.json'`, "open 'a/b.json'"],
    ['another Windows drive', WINDOWS_ROOT, String.raw`open 'D:\x\y.json'`, "open '.../y.json'"],
    ['a UNC path', POSIX_ROOT, String.raw`open '\\host\share\y.json'`, "open '.../y.json'"],
    ['a file URL under the root, keeping its fragment', POSIX_ROOT, 'at "file:///tmp/proj/a%20b.json#/properties/x"', 'at "a b.json#/properties/x"'],
    ['a Windows file URL under the root', WINDOWS_ROOT, 'at file:///C:/proj/a.json', 'at a.json'],
    ['a Windows file URL on another drive', WINDOWS_ROOT, 'at file:///D:/x/y.json', 'at .../y.json'],
    ['a file URL naming a host', POSIX_ROOT, 'at file://host/share/x.json', 'at .../x.json'],
    ['a file URL with an empty authority before a host', POSIX_ROOT, 'at file:////host/share/x.json', 'at .../x.json'],
    ['a path after [', POSIX_ROOT, 'refs [/Users/me/x.json]', 'refs [.../x.json]'],
    ['a path after {', POSIX_ROOT, 'refs {/Users/me/x.json}', 'refs {.../x.json}'],
    ['a path after =', POSIX_ROOT, 'path=/Users/me/x.json', 'path=.../x.json'],
    ['a file URL with one slash', POSIX_ROOT, 'at file:/tmp/proj/a.json', 'at a.json'],
    ['an upper-case FILE: URL', POSIX_ROOT, 'at FILE:///Users/me/x.json', 'at .../x.json'],
  ])('rewrites %s', (_label, roots, text, sanitized) => {
    expect(sanitizePaths(text, roots, [])).toBe(sanitized);
  });

  it('shows a path under a known folder whose name holds a space by its basename alone', () => {
    const text = String.raw`cannot be read: EACCES: open 'C:\Users\Jane Doe\other\x.json'`;

    expect(sanitizePaths(text, WINDOWS_ROOT, [String.raw`C:\Users\Jane Doe`])).toBe("cannot be read: EACCES: open '.../x.json'");
  });

  it('shows a POSIX path under a known folder whose name holds a space by its basename alone', () => {
    expect(sanitizePaths('at /home/Jane Doe/other dir/x.json', POSIX_ROOT, ['/home/Jane Doe/other dir'])).toBe('at .../x.json');
  });

  it.each([
    ['a JSON Pointer', "holds nothing at '#/$defs/nope'"],
    ['a URL', "declares $schema 'http://json-schema.org/draft-07/schema#'"],
    ['a relative path', 'names no file: defs/a.json'],
    ['a parent-relative path', 'names no file: ../a.json'],
    ['a regular expression Ajv quotes', 'pattern "(": Invalid regular expression: /(/u: Unterminated group'],
  ])('leaves %s alone', (_label, text) => {
    expect(sanitizePaths(text, POSIX_ROOT, [])).toBe(text);
  });
});
