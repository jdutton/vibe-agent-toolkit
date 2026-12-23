/**
 * The synthetic-root path sweep: every helper of `SyntheticPaths` and `RootEdge` over one shape list,
 * against two oracles that share nothing with the helper they check.
 *
 * 1. TypeScript at the synthetic root: `resolve` against the `fileNames` TypeScript's own config
 *    parse gives for a `files` entry; `isRooted` against whether that parse joins the entry to the
 *    config's directory; `inside` against `relative`; the classifiers against the asked paths of a
 *    package-name `extends` that is not a member (today's `TSCONFIG_PARSE_ERRORS`, not
 *    `TSCONFIG_EXTENDS_OUTSIDE_ROOT`).
 * 2. Real tsc at a real temporary root (a directory whose name is not the synthetic root's, read through `ts.sys`):
 *    every shape parsed there under nine config templates, its `fileNames`, option path values and
 *    error codes relativized against the real root, and compared with the helpers' answers at the
 *    synthetic root. A shape that is not rooted is compared climb for climb up to the shallower
 *    root's depth (a climb names the same level at both); past it, and for a rooted shape, the two roots
 *    differ in depth, so an outside path is compared by what follows its `..` climbs.
 *
 * With `process.cwd` spied to a sentinel, no result of either arm contains it.
 *
 * ## The exclusions
 *
 * A closed, named list: a shape that differs from real tsc and is on none of these fails. Each is a
 * line under "Limits of the synthetic root" in docs/architecture/fact-extractors.md.
 * - `reentry-via-synthetic-root`: a climb that re-enters through the synthetic root's own directory name (`../vat-root/x.ts`; `../VAT-ROOT/x.ts` when the root
 *   folds case) reads the root's own file at the synthetic root and the outside one at a real root.
 * - `real-root-own-name`: a path spelling the real root's own location is outside at the synthetic root.
 * - `real-path-under-synthetic-root`: a real absolute path spelled `/vat/vat-root/...` (`/VAT/VAT-ROOT/...` when the root folds case) is read as inside.
 *
 * ## Planted reds (the three mutants below run the same sweep over a mutated helper)
 *
 * - Every helper swapped for its `path.posix` counterpart. Observable: `resolve('/vat/vat-root/a', 'C:/Repo/src/a.ts')`
 *   is `/vat/vat-root/a/C:/Repo/src/a.ts`, and `relative('C:/out')` carries the sentinel. A correct build
 *   gives TypeScript's own answers, which this file compares with TypeScript's parse.
 * - `isRootedDiskPath` for `isRooted`. Observable: `isRooted('file:///C:/x.ts')` is false where the
 *   parse does not join it. A correct build uses `getRootLength`, which agrees with the parse.
 * - `relative` drops a climb of two (`../../x.ts` as `../x.ts`). Observable: the climb counts differ from real tsc's. A
 *   comparison that counts climbs out cannot see it; one that compares them as counted does.
 * - `relative` keeps `/` absolute. Observable: `relative('/node_modules')` is `/node_modules` where real
 *   tsc gives a `..` climb to `node_modules`. A correct build spells it as TypeScript does.
 * The mutants stay green on a correct build: they assert the sweep SEES the difference.
 */

import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { compareCodeUnits, safePath, toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isBelowWithoutTypeScript, joinedKeepingClimbs, joinedWithoutTypeScript, leavesRootWithoutTypeScript, parentDirectoryWithoutTypeScript, rootEdgeOf, SYNTHETIC_ROOT, syntheticPathsOf, type SyntheticPaths, type TsPathFunctions } from '../../src/projection/synthetic-root.js';
import type ts from '../../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';

/** A directory no result may contain: nothing here may read the working directory. */
const SENTINEL = '/sentinel-cwd-must-never-appear';

/** The shape list; `{rootName}` and `{rootAbs}` are the real root's directory name and absolute path. */
const SHAPES: readonly string[] = [
  // plain and relative
  'x.ts', 'base.json', './base.json', '../base.json', '${configDir}/base.json', './x.ts', 'sub/x.ts', 'sub/../x.ts', '../x.ts', '../../x.ts', './sub/../../x.ts', '../sub/x.ts',
  // POSIX absolute, and the ancestor probes
  '/home/u/x.ts', '/', '/node_modules', '/package.json', '/node_modules/pkg/tsconfig.json', '/vat/vat-root/x.ts', '/VAT/VAT-ROOT/x.ts', '/vat/vat-root/../shared/x.ts', '/vat/vat-root',
  // Windows spellings, on every platform
  'C:/Repo/src/a.ts', String.raw`C:\Repo\src\a.ts`, 'c:/repo/a.ts', 'D:/x.ts', 'D:', '//server/share/x.ts', String.raw`\\server\share\x.ts`,
  // file URLs
  'file:///C:/x.ts', 'file:///home/x.ts',
  // backslash separators
  String.raw`a\b\c.ts`, String.raw`..\x.ts`,
  // re-entry through a directory named like the synthetic root, and through the real root's own name
  '../vat-root/x.ts', '../../vat/vat-root/base.json', '../VAT-ROOT/x.ts', '../../VAT/VAT-ROOT/x.ts', '../{rootName}/x.ts', '../../{rootName}/x.ts', '{rootAbs}/x.ts', '{rootAbs}/../x.ts',
  // a glob one level up: the parent of the root holds files, so TypeScript's include walk must name it as a base path
  '../*.ts', '../**/*',
  // the template TypeScript substitutes
  '${configDir}/x.ts', '${configDir}/sub/x.ts', '${configDir}/../x.ts', '${configDir}/../shared/x.ts', '${configDir}/..', '${configDir}/../..',
];

/** Config directories: the root's own, and one below it. */
const DIRECTORIES = ['', 'a'] as const;
type Directory = (typeof DIRECTORIES)[number];

/** The shapes only `include` runs on: they walk the root's parent, which holds `OUTSIDE_FILES`. */
const OUTSIDE_GLOBS: ReadonlySet<string> = new Set(['../*.ts', '../**/*']);

/** One config template: the text for a shape, and how an observation reads the parse. */
interface Template {
  readonly name: string;
  readonly text: (shape: string) => string;
  /** Whether the template runs on a shape: `include` makes real tsc WALK the directory it names, so it runs only on shapes that stay inside the fixture. */
  readonly applies?: (shape: string) => boolean;
}

/** @returns Whether a shape names a place under the config's own directory by a plain relative or template spelling */
function staysInFixture(shape: string): boolean {
  return !shape.includes('..') && !shape.startsWith('/') && !shape.startsWith(String.raw`\\`) && !/^(?:[A-Za-z]:|file:|\{rootAbs\})/u.test(shape);
}

const TEMPLATES: readonly Template[] = [
  { name: 'files', text: (shape) => JSON.stringify({ files: [shape] }) },
  { name: 'include', text: (shape) => JSON.stringify({ include: [shape] }), applies: (shape) => staysInFixture(shape) || OUTSIDE_GLOBS.has(shape) },
  { name: 'outDir', text: (shape) => JSON.stringify({ compilerOptions: { outDir: shape }, files: ['x.ts'] }) },
  { name: 'typeRoots', text: (shape) => JSON.stringify({ compilerOptions: { typeRoots: [shape] }, files: ['x.ts'] }) },
  { name: 'baseUrl', text: (shape) => JSON.stringify({ compilerOptions: { baseUrl: shape, rootDir: shape, tsBuildInfoFile: shape }, files: ['x.ts'] }) },
  { name: 'references', text: (shape) => JSON.stringify({ references: [{ path: shape }], files: ['x.ts'] }) },
  { name: 'rootDirs', text: (shape) => JSON.stringify({ compilerOptions: { rootDirs: [shape] }, files: ['x.ts'] }) },
  { name: 'extends', text: (shape) => JSON.stringify({ extends: shape, files: ['x.ts'] }) },
  { name: 'paths', text: (shape) => JSON.stringify({ compilerOptions: { paths: { '@/*': [shape] } }, files: ['x.ts'] }) },
];

/** The files both roots hold, root-relative. */
const FIXTURE_FILES = ['tsconfig.json', 'base.json', 'x.ts', 'a/tsconfig.json', 'a/base.json', 'a/x.ts', 'sub/x.ts'];

/** The files both roots' parent holds, parent-relative: what a `..` entry, an `extends` and a glob one level up reach. */
const OUTSIDE_FILES = ['x.ts', 'base.json'];

/** The internals the sweep reads beyond `TsPathFunctions`. */
interface SweepTs extends TsPathFunctions {
  readonly isRootedDiskPath: (path: string) => boolean;
  readonly getDirectoryPath: (path: string) => string;
  readonly matchFiles: (...args: unknown[]) => string[];
}

/** What one parse says, every absolute path relativized. */
interface Observation {
  readonly fileNames: readonly string[];
  readonly errors: readonly number[];
  readonly extended: readonly string[];
  readonly references: readonly string[];
  readonly options: Readonly<Record<string, unknown>>;
}

/** @returns The shape's segments from its first `..` on; none when it never climbs */
function segmentsAfterFirstClimb(shape: string): string[] {
  const segments = toForwardSlashAnyPlatform(shape).split('/');
  const climb = segments.indexOf('..');
  return climb < 0 ? [] : segments.slice(climb);
}

/** The synthetic root's own directory name: what a climb re-enters through. */
const SYNTHETIC_NAME = path.posix.basename(SYNTHETIC_ROOT);

/** The three named exclusions: each a predicate over the shape text. */
const EXCLUSIONS: Readonly<Record<'reentry-via-synthetic-root' | 'real-root-own-name' | 'real-path-under-synthetic-root', (shape: string, rootName: string, rootAbs: string) => boolean>> = {
  'reentry-via-synthetic-root': (shape) => segmentsAfterFirstClimb(shape).some((segment) => segment.toLowerCase() === SYNTHETIC_NAME),
  'real-root-own-name': (shape, rootName, rootAbs) => shape.startsWith(rootAbs) || segmentsAfterFirstClimb(shape).includes(rootName),
  'real-path-under-synthetic-root': (shape) => shape.toLowerCase() === SYNTHETIC_ROOT || shape.toLowerCase().startsWith(`${SYNTHETIC_ROOT}/`),
};

let typescript: typeof ts;
let sweepTs: SweepTs;
let realRoot: string;
let rootName: string;
let baseDirectory: string;
let foldsCase: boolean;

beforeAll(async () => {
  // The whole module: this compares against TypeScript's own reads of a real tree.
  typescript = await loadVendoredTypeScript() as typeof ts;
  sweepTs = typescript as unknown as SweepTs;
  baseDirectory = mkdirSyncReal(safePath.join(normalizedTmpdir(), `vat-sweep-${randomUUID()}`), { recursive: true });
  rootName = 'sweep-root';
  realRoot = safePath.join(baseDirectory, rootName);
  for (const directory of ['', 'a', 'sub']) mkdirSyncReal(safePath.join(realRoot, directory), { recursive: true });
  for (const file of FIXTURE_FILES) writeFileSync(safePath.join(realRoot, file), file.endsWith('.json') ? '{}' : '');
  for (const file of OUTSIDE_FILES) writeFileSync(safePath.join(baseDirectory, file), '{}');
  foldsCase = !typescript.sys.useCaseSensitiveFileNames;
});

afterAll(() => {
  rmSync(baseDirectory, { recursive: true, force: true });
});

/** @returns The shape with the real root's name and path in */
function shaped(shape: string): string {
  return shape.replaceAll('{rootName}', rootName).replaceAll('{rootAbs}', realRoot);
}

/** @returns The virtual tree's directories and files at `root` (the synthetic root unless told otherwise) */
function syntheticHost(record?: (call: string, path: string) => void, root: string = SYNTHETIC_ROOT): ts.ParseConfigHost {
  const files = new Map<string, string>([
    ...FIXTURE_FILES.map((file) => [`${root}/${file}`, file.endsWith('.json') ? '{}' : ''] as [string, string]),
    ...OUTSIDE_FILES.map((file) => [`${path.posix.dirname(root)}/${file}`, '{}'] as [string, string]),
  ]);
  const directories = new Set<string>([root]);
  for (const file of files.keys()) for (let dir = path.posix.dirname(file); dir.length > 1; dir = path.posix.dirname(dir)) directories.add(dir);
  const entriesOf = (directory: string): { files: string[]; directories: string[] } => ({
    files: [...files.keys()].filter((file) => path.posix.dirname(file) === directory).map((file) => path.posix.basename(file)),
    directories: [...directories].filter((each) => path.posix.dirname(each) === directory && each !== directory).map((each) => path.posix.basename(each)),
  });
  const caseSensitive = !foldsCase;
  return {
    useCaseSensitiveFileNames: caseSensitive,
    fileExists: (file) => (record?.('fileExists', file), files.has(file)),
    directoryExists: (directory) => (record?.('directoryExists', directory), directories.has(directory)),
    readFile: (file) => (record?.('readFile', file), files.get(file)),
    readDirectory: (directory, extensions, excludes, includes, depth) => sweepTs.matchFiles(
      directory, extensions, excludes, includes, caseSensitive, root, depth, entriesOf, (each: string) => each,
    ),
  };
}

/** @returns TypeScript's parse of `text` as the config in `directory` of `root` */
function parseAt(host: ts.ParseConfigHost, root: string, directory: Directory, text: string): ts.ParsedCommandLine {
  const base = directory === '' ? root : `${root}/${directory}`;
  const fileName = `${base}/tsconfig.json`;
  return typescript.parseJsonSourceFileConfigFileContent(typescript.parseJsonText(fileName, text), host, base, undefined, fileName);
}

// Lexical on purpose: these classify strings TypeScript relativized, never a path on disk.
const CLIMB = /^\.\.(?:\/|$)/u;
const climbs = (relative: string): boolean => CLIMB.test(relative);

/** @returns The levels a climb can rise before it reaches a root's `/`: the shallower of the two roots' depths */
function sharedDepth(): number {
  const real = toForwardSlashAnyPlatform(realRoot).split('/').filter((segment) => segment !== '' && !segment.endsWith(':')).length;
  return Math.min(toForwardSlashAnyPlatform(SYNTHETIC_ROOT).split('/').filter(Boolean).length, real);
}

/** @returns How many `..` a relativized path climbs */
function climbCount(relative: string): number {
  let count = 0;
  for (let rest = relative; climbs(rest); rest = rest.slice(rest === '..' ? 2 : 3)) count++;
  return count;
}

/**
 * @param relative - A relativized path
 * @param exact - Whether the climbs are compared as counted: a shape that is not rooted, so its climbs mean the same at both roots until they pass the shallower root's `/`
 * @returns The path as it is, or with its `..` climbs counted out: two roots differ in depth, so an outside path is then its remainder
 */
function canonical(relative: string, exact: boolean): string {
  if (!climbs(relative) || (exact && climbCount(relative) <= sharedDepth())) return relative;
  let rest = relative;
  while (climbs(rest)) rest = rest.slice(rest === '..' ? 2 : 3);
  return `OUT:${rest}`;
}

/** The path options the templates set. */
const PATH_OPTIONS = ['outDir', 'rootDirs', 'typeRoots', 'baseUrl', 'rootDir', 'tsBuildInfoFile', 'pathsBasePath'] as const;

/** @returns What `parsed` says, every absolute path through `relative` */
function observe(parsed: ts.ParsedCommandLine, relative: (absolute: string) => string, substituted: boolean, relativeToBase: (base: string, absolute: string) => string, exact: boolean, seen?: string[]): Observation {
  const rel = (absolute: string): string => {
    const value = relative(absolute);
    seen?.push(value);
    return value;
  };
  const options: Record<string, unknown> = {};
  const raw = parsed.options as Record<string, unknown>;
  for (const name of PATH_OPTIONS) {
    const value = raw[name];
    if (typeof value === 'string') options[name] = canonical(rel(value), exact);
    else if (Array.isArray(value)) options[name] = value.map((each: string) => canonical(rel(each), exact));
  }
  const paths = raw['paths'] as Record<string, string[]> | undefined;
  const target = paths?.['@/*']?.[0];
  if (target !== undefined && typeof raw['pathsBasePath'] === 'string') {
    // A substituted target is stored against its base path; every other stays verbatim.
    options['pathsTarget'] = substituted ? canonical(relativeToBase(raw['pathsBasePath'], target), exact) : target;
  }
  return {
    fileNames: parsed.fileNames.map((name) => canonical(rel(name), exact)),
    errors: parsed.errors.map((error) => error.code).sort((a, b) => a - b),
    references: (parsed.projectReferences ?? []).map((reference) => canonical(rel(reference.path), exact)),
    extended: ((raw['configFile'] as ts.TsConfigSourceFile | undefined)?.extendedSourceFiles ?? []).map((name) => canonical(rel(name), exact)),
    options,
  };
}

/** @returns Whether a shape's climbs are compared as counted: it is not rooted, so a climb names the same level at both roots */
function isExact(shape: string): boolean {
  return sweepTs.getRootLength(shape) === 0;
}

/** One (template, directory, shape) cell. */
interface Cell { readonly template: Template; readonly directory: Directory; readonly shape: string }

/** @returns A cell's identity */
function cellKey(cell: Cell): string {
  return `${cell.template.name}\0${cell.directory}\0${cell.shape}`;
}

/** @returns Every cell of the sweep */
function cells(): Cell[] {
  return TEMPLATES.flatMap((template) => DIRECTORIES.flatMap((directory) => SHAPES.filter((shape) => template.applies?.(shape) ?? !OUTSIDE_GLOBS.has(shape)).map((shape) => ({ template, directory, shape }))));
}

/** Every relativized value the real arm saw, for the `leavesRoot` check. */
const realValues: string[] = [];

/** Check the TypeScript-free `leavesRoot` on one value against the TypeScript-derived one and real tsc's own rule (`getRootLength` or a `..` climb). */
function checkLeavesRoot(helpers: SyntheticPaths, value: string, report: Report): void {
  const free = leavesRootWithoutTypeScript(value);
  const derived = helpers.leavesRoot(value);
  const realTsc = sweepTs.getRootLength(value) > 0 || climbs(value);
  if (free !== derived || free !== realTsc) report.leavesRootMismatches.push(`${JSON.stringify(value)}: TypeScript-free ${String(free)}, derived ${String(derived)}, real tsc ${String(realTsc)}`);
}

/** @returns Whether a shape is rooted outside the synthetic root's own "/" family: POSIX-absolute or drive-spelled */
function foreignRooted(shape: string): boolean {
  return /^(?:\/(?!\/)|[A-Za-z]:[/\\])/u.test(shape);
}

/**
 * The real-root arm: its observation per cell, from `host` parsing at the global `realRoot`.
 *
 * The synthetic root is "/vat/vat-root" on every platform. Where the real root is drive-rooted ("C:/..."),
 * a path real tsc gives from a foreign-rooted shape (POSIX-absolute or drive-spelled) that lands outside the
 * real root is relativized against that "/"-rooted stand-in: across two roots `getRelativePathFromDirectory`
 * hands the target back unchanged, so the real root would only compare roots the synthetic arm never has.
 * Every other path, including the in-root `fileNames` of those same cells, is relativized against the real
 * root. So on a drive-rooted real root a foreign-rooted shape's out-of-root answers are compared with the
 * stand-in's, not with a real "/"; only a POSIX real root compares them with a real "/". The drive-rooted
 * arm also runs on every platform, over a virtual drive-rooted tree (see the test of that name).
 */
function realArm(host: ts.ParseConfigHost = typescript.sys): ReadonlyMap<string, Observation> {
  const result = new Map<string, Observation>();
  const driveRooted = !realRoot.startsWith('/');
  for (const cell of cells()) {
    const text = shaped(cell.shape);
    const foreign = driveRooted && foreignRooted(text);
    const toRelative = (absolute: string): string => {
      const normalized = sweepTs.normalizePath(absolute);
      const own = sweepTs.getRelativePathFromDirectory(realRoot, normalized, foldsCase);
      const inRoot = !climbs(own) && sweepTs.getRootLength(own) === 0;
      return foreign && !inRoot ? sweepTs.getRelativePathFromDirectory(SYNTHETIC_ROOT, normalized, foldsCase) : own;
    };
    const parsed = parseAt(host, realRoot, cell.directory, cell.template.text(text));
    const substituted = text.startsWith('${configDir}');
    result.set(cellKey(cell), observe(parsed, toRelative, substituted, (base, absolute) => sweepTs.getRelativePathFromDirectory(base, absolute, foldsCase), isExact(text), realValues));
  }
  return result;
}

/** What a sweep of one helper found. */
interface Report {
  readonly unexplained: string[];
  readonly excluded: Map<string, number>;
  readonly resolveMismatches: string[];
  readonly rootedMismatches: string[];
  readonly insideMismatches: string[];
  readonly sentinelHits: string[];
  /** Values where the TypeScript-free `leavesRoot` differs from the TypeScript-derived one or from real tsc's own classification. */
  readonly leavesRootMismatches: string[];
}

/** @returns The named exclusion a differing shape falls under, if any */
function exclusionOf(text: string): keyof typeof EXCLUSIONS | undefined {
  return (Object.keys(EXCLUSIONS) as Array<keyof typeof EXCLUSIONS>).find((each) => EXCLUSIONS[each](text, rootName, realRoot));
}

/** Compare every cell's observation at the synthetic root with real tsc's, filling `report`. */
function compareCells(helpers: SyntheticPaths, real: ReadonlyMap<string, Observation>, report: Report): void {
  const host = syntheticHost();
  for (const cell of cells()) {
    const text = shaped(cell.shape);
    const parsed = parseAt(host, SYNTHETIC_ROOT, cell.directory, cell.template.text(text));
    const seen: string[] = [];
    const synthetic = observe(parsed, (absolute) => helpers.relative(absolute), text.startsWith('${configDir}'), (base, absolute) => helpers.relativeToBase(base, absolute), isExact(text), seen);
    for (const value of seen) checkLeavesRoot(helpers, value, report);
    if (JSON.stringify(synthetic).includes(SENTINEL)) report.sentinelHits.push(`${cell.template.name} ${cell.directory} ${text}`);
    const expected = real.get(cellKey(cell));
    if (JSON.stringify(synthetic) !== JSON.stringify(expected)) {
      const name = exclusionOf(text);
      if (name === undefined) report.unexplained.push(`${cell.template.name} @${cell.directory || '.'} ${JSON.stringify(text)}: synthetic ${JSON.stringify(synthetic)} real ${JSON.stringify(expected)}`);
      else report.excluded.set(name, (report.excluded.get(name) ?? 0) + 1);
    }
    for (const name of parsed.fileNames) {
      const inside = helpers.inside(name);
      if (inside !== undefined && inside !== helpers.relative(name)) report.insideMismatches.push(`${text}: ${name}`);
    }
  }
}

/** Compare `resolve` and `isRooted` with TypeScript's own parse of a `files` entry, over two bases. */
function compareEntries(helpers: SyntheticPaths, report: Report): void {
  const host = syntheticHost();
  // Two bases three directories deep, so no shape climbs out of either to a common ancestor: the parse
  // joins an entry exactly when the two bases give different files.
  const bases = [`${SYNTHETIC_ROOT}/d1/d2/d3`, `${SYNTHETIC_ROOT}/e1/e2/e3`] as const;
  for (const shape of SHAPES.filter((each) => !each.startsWith('${configDir}'))) {
    const text = shaped(shape);
    const [first, second] = bases.map((base) => typescript.parseJsonSourceFileConfigFileContent(
      typescript.parseJsonText(`${base}/tsconfig.json`, JSON.stringify({ files: [text] })), host, base, undefined, `${base}/tsconfig.json`,
    ).fileNames[0]);
    if (first === undefined || second === undefined) continue;
    if (helpers.resolve(bases[0], text) !== first || helpers.resolve(bases[1], text) !== second) report.resolveMismatches.push(`${text}: ${helpers.resolve(bases[0], text)} vs ${first}`);
    if (helpers.isRooted(text) !== (first === second)) report.rootedMismatches.push(`${text}: isRooted ${String(helpers.isRooted(text))}, parse joined ${String(first !== second)}`);
  }
}

/** Run the sweep's helper-dependent comparisons; the real arm is passed in. */
function sweep(helpers: SyntheticPaths, real: ReadonlyMap<string, Observation>): Report {
  const report: Report = { unexplained: [], excluded: new Map(), resolveMismatches: [], rootedMismatches: [], insideMismatches: [], sentinelHits: [], leavesRootMismatches: [] };
  compareCells(helpers, real, report);
  compareEntries(helpers, report);
  // The shapes themselves, as a stored root-relative spelling: every one of them, with its backslash and URL forms.
  for (const shape of SHAPES) checkLeavesRoot(helpers, shaped(shape), report);
  for (const value of new Set(realValues)) checkLeavesRoot(helpers, value, report);
  return report;
}

/** The exclusions every sweep must see fire. */
const EXCLUSION_NAMES = ['real-path-under-synthetic-root', 'real-root-own-name', 'reentry-via-synthetic-root'];

/** Assert a sweep found nothing unexplained, that its oracle is not vacuous, and that the real arm never held the working directory. */
function expectAgreement(report: Report, realArmResult: ReadonlyMap<string, Observation>): void {
  expect(report.unexplained).toEqual([]);
  expect(report.resolveMismatches).toEqual([]);
  expect(report.rootedMismatches).toEqual([]);
  expect(report.insideMismatches).toEqual([]);
  expect(report.sentinelHits).toEqual([]);
  expect(report.leavesRootMismatches).toEqual([]);
  expect([...realArmResult.values()].some((observation) => observation.extended.length > 0)).toBe(true);
  expect(JSON.stringify([...realArmResult.values()])).not.toContain(SENTINEL);
}

describe('the synthetic-root path sweep', () => {
  let real: ReadonlyMap<string, Observation>;
  let cwd: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(SENTINEL);
    real = realArm();
  });
  afterAll(() => {
    cwd.mockRestore();
  });

  it('agrees with real tsc at a real root on every shape, outside the three named exclusions, and with TypeScript at the synthetic root', () => {
    const report = sweep(syntheticPathsOf(sweepTs, foldsCase), real);
    expectAgreement(report, real);
    // Each exclusion is a real difference: one that never fires is a stale line of the Breaking list.
    expect([...report.excluded.keys()].sort(compareCodeUnits)).toEqual(EXCLUSION_NAMES);
  });

  // On a drive-rooted real root a foreign-rooted shape's out-of-root answers are relativized against the "/"-rooted
  // stand-in (see `realArm`), so those cells are compared with a stand-in, not an independent oracle: they are compared
  // with a real "/" only where the real root is POSIX (the test above). The in-root answers of every cell, every
  // relative shape, and the exclusions are checked here against the drive-rooted, case-folding tree.
  it('agrees with a drive-rooted, case-folding virtual real root on in-root and relative cells (foreign-rooted out-of-root cells are compared only on a POSIX real root), under the same three exclusions', () => {
    const saved = { realRoot, rootName, foldsCase };
    try {
      rootName = 'sweep-root';
      realRoot = `C:/Users/runneradmin/AppData/Local/Temp/vat-sweep-virtual/${rootName}`;
      foldsCase = true;
      const windowsReal = realArm(syntheticHost(undefined, realRoot));
      const report = sweep(syntheticPathsOf(sweepTs, true), windowsReal);
      expectAgreement(report, windowsReal);
      expect([...report.excluded.keys()].sort(compareCodeUnits)).toEqual(EXCLUSION_NAMES);
    } finally {
      ({ realRoot, rootName, foldsCase } = saved);
    }
  });

  it('spells the ancestor probes of a package-name extends as TypeScript does, so each refuses as a parse error and not as an outside reach', () => {
    const helpers = syntheticPathsOf(sweepTs, foldsCase);
    const asked: string[] = [];
    const host = syntheticHost((_call, each) => {
      if (sweepTs.getRootLength(each) > 0) asked.push(helpers.relative(each));
    });
    parseAt(host, SYNTHETIC_ROOT, 'a', JSON.stringify({ extends: '@scope/not-a-member', files: ['x.ts'] }));
    const outside = asked.filter((each) => helpers.leavesRoot(each));
    expect(outside.length).toBeGreaterThan(0);
    expect(outside.filter((each) => !helpers.isResolutionProbe(each))).toEqual([]);
    expect(outside).toContain('../node_modules');
  });

  it('keeps today\'s classifiers on today\'s inputs', () => {
    const helpers = syntheticPathsOf(sweepTs, foldsCase);
    for (const leaves of ['..', '../x', '../../x/y', '/', '/x', 'C:/x']) expect(helpers.leavesRoot(leaves)).toBe(true);
    for (const stays of ['', 'x', 'a/b', '..x', '.../x', 'a/../b', '.']) expect(helpers.leavesRoot(stays)).toBe(false);
    for (const probe of ['..', '../..', '../node_modules', '../../node_modules', '../package.json', '../../package.json', '../node_modules/@types', '../../node_modules/@types']) expect(helpers.isResolutionProbe(probe)).toBe(true);
    for (const named of ['../x', '../node_modules/x/tsconfig.json', '../node_modules/package.json', '../x/package.json', 'node_modules/x', '../node_modules/@types/node', '../@types']) expect(helpers.isResolutionProbe(named)).toBe(false);
  });

  it('holds the TypeScript-free parent, join and containment helpers to TypeScript\'s own answers', () => {
    const helpers = syntheticPathsOf(sweepTs, false);
    const values = ['', 'a', 'a/b', 'a/b/c.ts', 'packages/app/src/index.ts', 'node_modules', 'node_modules/@s/p', 'abc', 'a b/c'];
    for (const value of values) {
      expect(parentDirectoryWithoutTypeScript(value), value).toBe(sweepTs.getDirectoryPath(value));
      for (const rest of ['x', 'x/y.ts', 'node_modules/p']) expect(joinedWithoutTypeScript(value, rest), `${value} + ${rest}`).toBe(sweepTs.combinePaths(value, rest));
      for (const directory of values) expect(isBelowWithoutTypeScript(value, directory), `${value} below ${directory}`).toBe(helpers.isBelow(value, directory));
    }
  });

  it('joins and normalizes as TypeScript does, keeping every climb TypeScript would clamp', () => {
    const helpers = syntheticPathsOf(sweepTs, false);
    for (const [directory, rest] of [['', 'x'], ['a', '../x'], ['a/b', '../../x'], ['a', './sub/../y'], ['', '..'], ['', '../../x'], ['a', '../..']] as const) {
      expect(joinedKeepingClimbs(directory, rest), `${directory} + ${rest}`).toBe(helpers.joinRelative(directory, rest));
    }
    // Past the synthetic root's `/` TypeScript stops, and the join does not.
    expect(helpers.joinRelative('', '../../../x')).toBe('../../x');
    expect(joinedKeepingClimbs('', '../../../x')).toBe('../../../x');
    expect(joinedKeepingClimbs('a', '../../../../x')).toBe('../../../x');
    expect(joinedKeepingClimbs('a/..', 'b/./c')).toBe('b/c');
  });

  it('plants no real root into the answers it builds from the edge', () => {
    const edge = rootEdgeOf(sweepTs, realRoot, foldsCase);
    expect(edge.relative(`${SYNTHETIC_ROOT}/a/x.ts`)).toBe('a/x.ts');
    expect(JSON.stringify([edge.relative('C:/out'), edge.relative('/')])).not.toContain(SENTINEL);
  });

  describe('the mutants the sweep must see (the plan\'s planted reds)', () => {
    it('a path.posix helper: C:/Repo/src/a.ts resolves under the base, and relative of C:/out carries the working directory', () => {
      const posix: TsPathFunctions = {
        ...sweepTs,
        getNormalizedAbsolutePath: (entry, base) => path.posix.resolve(base, entry),
        getRelativePathFromDirectory: (from, to) => path.posix.relative(from, to),
        normalizePath: (each) => path.posix.normalize(each),
      };
      const mutant = syntheticPathsOf(posix, foldsCase);
      expect(mutant.resolve(`${SYNTHETIC_ROOT}/a`, 'C:/Repo/src/a.ts')).toBe(`${SYNTHETIC_ROOT}/a/C:/Repo/src/a.ts`);
      expect(mutant.relative('C:/out')).toContain(SENTINEL.slice(1));
      expect(syntheticPathsOf(sweepTs, foldsCase).resolve(`${SYNTHETIC_ROOT}/a`, 'C:/Repo/src/a.ts')).toBe('C:/Repo/src/a.ts');
      const report = sweep(mutant, real);
      expect(report.resolveMismatches.length + report.unexplained.length + report.sentinelHits.length).toBeGreaterThan(0);
    });

    it('isRootedDiskPath for isRooted: a file URL is not rooted', () => {
      const mutant: SyntheticPaths = { ...syntheticPathsOf(sweepTs, foldsCase), isRooted: (each) => sweepTs.isRootedDiskPath(each) };
      expect(mutant.isRooted('file:///C:/x.ts')).toBe(false);
      expect(syntheticPathsOf(sweepTs, foldsCase).isRooted('file:///C:/x.ts')).toBe(true);
      expect(sweep(mutant, real).rootedMismatches.join()).toContain('file:///C:/x.ts');
    });

    it('relative drops a climb of two: a relative shape that climbs to the filesystem root names another place', () => {
      const correct = syntheticPathsOf(sweepTs, foldsCase);
      const mutant: SyntheticPaths = { ...correct, relative: (each) => correct.relative(each).replace(/^\.\.\/\.\.\//u, '../') };
      expect(correct.relative('/x.ts')).toBe('../../x.ts');
      expect(mutant.relative('/x.ts')).toBe('../x.ts');
      // Counting the climbs out cannot see it; comparing them as counted does.
      expect(sweep(mutant, real).unexplained.join('\n')).toContain('"../x.ts"');
    });

    it('relative keeps / absolute: the ancestor probe is not a climb', () => {
      const correct = syntheticPathsOf(sweepTs, foldsCase);
      const mutant: SyntheticPaths = {
        ...correct,
        relative: (each) => (correct.inside(each) === undefined && each.startsWith('/') ? each : correct.relative(each)),
      };
      expect(mutant.relative('/node_modules')).toBe('/node_modules');
      expect(correct.relative('/node_modules')).toBe('../../node_modules');
      expect(sweep(mutant, real).unexplained.join('\n')).toContain('/node_modules');
    });
  });
});
