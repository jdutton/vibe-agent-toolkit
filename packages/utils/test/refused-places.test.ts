/** Where a path is when the system, or VAT, will not say all of it. */
import { chmodSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { safePath, toForwardSlash } from '../src/index.js';
import { createSymlink, entrancesOf, normalizePath, placesUnder, refusedPathIn, symlinkCapability } from '../src/io.js';
import { CANNOT_DENY_READS, plantFiles, tempDirTracker } from '../src/testing.js';

const LINKS = symlinkCapability();
const withLinks = it.skipIf(LINKS === null);
const withDenial = it.skipIf(CANNOT_DENY_READS);
const scratch = tempDirTracker('refused-places-');
const denied: string[] = [];
afterEach(() => {
  for (const path of denied.splice(0)) chmodSync(path, 0o755);
  scratch.cleanupAll();
});

function treeOf(files: Readonly<Record<string, string>>): string {
  const made = scratch.create();
  plantFiles(made, files);
  return toForwardSlash(normalizePath(made, { within: made }));
}

function link(root: string, from: string, to: string, type: 'file' | 'dir'): string {
  const path = safePath.join(root, from);
  if (LINKS !== null) createSymlink(LINKS, safePath.join(root, to), path, type);
  return path;
}

function deny(path: string): string {
  chmodSync(path, 0o000);
  denied.push(path);
  return path;
}

const failure = (path?: string): Error => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', ...(path !== undefined && { path }) });

describe('placesUnder', () => {
  withLinks('answers one place for a file and for the file through a link to its directory', () => {
    const root = treeOf({ 'real/x.md': 'x' });
    link(root, 'alias', 'real', 'dir');
    expect(placesUnder(root)(safePath.join(root, 'alias/x.md'))).toBe(safePath.join(root, 'real/x.md'));
  });

  withDenial('takes all beneath a directory that may not be entered for one place, in the directory that holds it', () => {
    const root = treeOf({ 'shut/in/a.md': 'a', 'shut/in/b.md': 'b' });
    deny(safePath.join(root, 'shut'));
    const placeOf = placesUnder(root);
    const [a, b] = ['shut/in/a.md', 'shut/in/b.md'].map((path) => placeOf(safePath.join(root, path)));
    expect(a).toBe(b);
    expect(a).toBe(safePath.join(root, 'shut/in'));
  });
});

describe('refusedPathIn', () => {
  it('is what was asked for, when the error names no path in it', () => {
    const root = treeOf({ 'a/x.md': 'x' });
    const part = safePath.join(root, 'a');
    for (const error of [new Error('no path'), failure(), failure(safePath.join(root, 'elsewhere'))]) expect(refusedPathIn(part, error, placesUnder(root))).toBe(part);
  });

  it('is the path the error names in it', () => {
    const root = treeOf({ 'a/x.md': 'x' });
    const path = safePath.join(root, 'a/x.md');
    expect(refusedPathIn(safePath.join(root, 'a'), failure(path), placesUnder(root))).toBe(path);
  });

  withLinks('is spelled as it was asked for, when the error names where a link leads', () => {
    const root = treeOf({ 'real/x.md': 'x' });
    const alias = link(root, 'alias', 'real', 'dir');
    expect(refusedPathIn(alias, failure(safePath.join(root, 'real/x.md')), placesUnder(root))).toBe(safePath.join(alias, 'x.md'));
  });

  withDenial('is the directory that may not be entered, and not what was asked about in it', () => {
    const root = treeOf({ 'a/shut/in/x.md': 'x' });
    const shut = deny(safePath.join(root, 'a/shut'));
    expect(refusedPathIn(safePath.join(root, 'a'), failure(safePath.join(shut, 'in/x.md')), placesUnder(root))).toBe(shut);
  });
});

describe('entrancesOf', () => {
  withLinks('is the first link of a refused chain, for each link of it, and ends in a cycle', () => {
    const root = treeOf({ 'x.md': 'x' });
    const inner = link(root, 'inner', 'x.md', 'file');
    const outer = link(root, 'outer', 'inner', 'file');
    const spelled = (path: string): string => path;
    const entranceOf = entrancesOf(spelled, [inner, outer, safePath.join(root, 'x.md')]);
    expect([inner, outer].map((path) => entranceOf(path))).toEqual([outer, outer]);
    const [one, two] = [link(root, 'one', 'two', 'file'), link(root, 'two', 'one', 'file')];
    expect([one, two]).toContain(entrancesOf(spelled, [one, two])(one));
  });
});
