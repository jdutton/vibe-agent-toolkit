/**
 * classifyPlace: the place a path acted on belongs to, decided lexically from strings the io module
 * hands it (the root's spellings, VAT's state roots, VAT's install directories). Pure: no fixture,
 * no filesystem. The spellings a real root resolves to are the integration test's job
 * (place-root-spellings.integration.test.ts).
 */

import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { classifyPlace, type PlaceGiven, VAT_INSTALL_DIRECTORIES, vatInstallDirectoriesOf } from '../src/io/place/classify.js';
import { PURPOSE_PLACES } from '../src/io/place/purposes.js';
import { safePath, toForwardSlash } from '../src/path-core.js';

/** Absolute on this host: a drive is added on Windows, so both sides of a comparison agree. */
const abs = (path: string): string => safePath.resolve(path);

const ROOT_NAMED = abs('/var/folders/t/project');
const ROOT_REAL = abs('/private/var/folders/t/project');
const TEMP = abs('/private/var/folders/t/T');
const CACHE = abs('/cache/vat');
const INSTALL = abs('/opt/global/node_modules/@vibe-agent-toolkit');

function given(root: readonly string[] | null): PlaceGiven {
  return { root, vatInstall: [INSTALL], vatState: () => [TEMP, CACHE] };
}

const WITH_ROOT = given([ROOT_NAMED, ROOT_REAL]);

describe('classifyPlace', () => {
  it.each([
    ['a member spelled through the named root', `${ROOT_NAMED}/docs/a.md`, 'root'],
    ['a member spelled through the real root (/var against /private/var)', `${ROOT_REAL}/docs/a.md`, 'root'],
    ['the root itself', ROOT_NAMED, 'root'],
    ['the root itself with a trailing slash', `${ROOT_REAL}/`, 'root'],
    ['a member whose name begins with two dots', `${ROOT_NAMED}/..cache/x`, 'root'],
    ['a VAT package in the root\'s node_modules', `${ROOT_NAMED}/node_modules/@vibe-agent-toolkit/utils/dist/index.js`, 'vatInstall'],
    ['the umbrella package in the root\'s node_modules', `${ROOT_NAMED}/node_modules/vibe-agent-toolkit/bin/vat`, 'vatInstall'],
    ['another package in the root\'s node_modules', `${ROOT_NAMED}/node_modules/yaml/dist/index.js`, 'package'],
    ['a nested node_modules in the root', `${ROOT_NAMED}/packages/a/node_modules/x/y.js`, 'package'],
  ])('%s is inside, place %s', (_name, path, place) => {
    expect(classifyPlace(path, WITH_ROOT)).toEqual({ place, inside: true });
  });

  it.each([
    ['a sibling whose name extends the root\'s', `${ROOT_NAMED}-evil/x`, 'host'],
    ['the root\'s parent', abs('/var/folders/t'), 'host'],
    ['a climb out through ..', `${ROOT_NAMED}/../other/x`, 'host'],
    ['VAT\'s install scope outside the root', `${INSTALL}/utils/dist/index.js`, 'vatInstall'],
    ['a package outside the root', abs('/usr/lib/node_modules/typescript/lib/tsc.js'), 'package'],
    ['a path under the temp root', `${TEMP}/vat-scratch/x`, 'vatState'],
    ['a node_modules under the temp root (state wins over package)', `${TEMP}/stage/node_modules/x`, 'vatState'],
    ['a path under the cache root', `${CACHE}/ns/parse/blob`, 'vatState'],
    ['the home directory', abs('/Users/someone/.claude/settings.json'), 'host'],
  ])('%s is outside, place %s', (_name, path, place) => {
    expect(classifyPlace(path, WITH_ROOT)).toEqual({ place, inside: false });
  });

  it('with no root, every path is unclassified and not inside', () => {
    for (const path of [`${ROOT_NAMED}/a`, `${TEMP}/x`, `${INSTALL}/utils`]) {
      expect(classifyPlace(path, given(null))).toEqual({ place: 'unclassified', inside: false });
    }
  });

  it('never asks for the state roots for a path inside the root (warm cost)', () => {
    const counting: PlaceGiven = {
      root: [ROOT_NAMED],
      vatInstall: [],
      vatState: () => {
        throw new Error('vatState asked for a path inside the root');
      },
    };
    expect(classifyPlace(`${ROOT_NAMED}/a.md`, counting).place).toBe('root');
  });

  it('never throws on an empty or a relative path, reading it from the current directory', () => {
    const cwdRoot = given([abs(process.cwd())]);
    expect(classifyPlace('', cwdRoot)).toEqual({ place: 'root', inside: true });
    expect(classifyPlace('relative/x.md', cwdRoot)).toEqual({ place: 'root', inside: true });
    expect(() => classifyPlace('', WITH_ROOT)).not.toThrow();
  });

  it('reads backslash spellings as the same path', () => {
    const path = `${ROOT_NAMED}/docs/a.md`.replaceAll('/', '\\');
    // On POSIX a backslash is a filename character, so only Windows reads it as a separator.
    const expected = process.platform === 'win32' ? 'root' : 'host';
    expect(classifyPlace(path, WITH_ROOT).place).toBe(expected);
  });
});

describe('vatInstallDirectoriesOf', () => {
  const urlOf = (path: string): string => pathToFileURL(abs(path)).href;

  it('is the install scope directory when utils runs from node_modules', () => {
    expect(vatInstallDirectoriesOf(urlOf('/opt/p/node_modules/@vibe-agent-toolkit/utils/dist/io/place/classify.js')))
      .toEqual([abs('/opt/p/node_modules/@vibe-agent-toolkit')]);
  });

  it('adds the umbrella package when the scope is nested under it', () => {
    expect(vatInstallDirectoriesOf(urlOf('/g/node_modules/vibe-agent-toolkit/node_modules/@vibe-agent-toolkit/utils/dist/io/place/classify.js')))
      .toEqual([abs('/g/node_modules/vibe-agent-toolkit/node_modules/@vibe-agent-toolkit'), abs('/g/node_modules/vibe-agent-toolkit')]);
  });

  it('is the workspace packages directory in a development checkout', () => {
    expect(vatInstallDirectoriesOf(urlOf('/w/vat/packages/utils/src/io/place/classify.ts'))).toEqual([abs('/w/vat/packages')]);
  });

  it('reads this checkout as its workspace packages directory', () => {
    const packagesDir = safePath.resolve(toForwardSlash(fileURLToPath(import.meta.url)), '../../..');
    expect(VAT_INSTALL_DIRECTORIES).toEqual([packagesDir]);
  });

  it('is nothing for any other layout', () => {
    expect(vatInstallDirectoriesOf(urlOf('/bundle/out/x/y/classify.js'))).toEqual([]);
  });
});

describe('PURPOSE_PLACES', () => {
  it('gives every purpose at least one place, network purposes network alone', () => {
    for (const [purpose, places] of Object.entries(PURPOSE_PLACES)) {
      expect(places.length, purpose).toBeGreaterThan(0);
    }
    for (const purpose of ['webCheck', 'webContent', 'serviceApi', 'modelDownload'] as const) {
      expect(PURPOSE_PLACES[purpose]).toEqual(['network']);
    }
    expect(PURPOSE_PLACES.projectRootSearch).not.toContain('network');
  });
});
