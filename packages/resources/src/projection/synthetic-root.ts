/**
 * The synthetic root, and the one module that decides anything about a path at it.
 *
 * TypeScript sees every analysis root as `/vat/vat-root`: no drive letter, no upper case, no
 * `node_modules`, the same on every machine. The real root is a prefix only the main thread knows
 * ({@link RootEdge}); a stored answer, a recorded question and a document hold root-relative paths,
 * so none holds the root.
 *
 * ## Every rule is TypeScript's own, or held to it
 *
 * {@link syntheticPathsOf} and {@link rootEdgeOf} join, normalize and classify nothing by hand: each
 * helper is one of TypeScript's own path functions (`getRootLength`, `getNormalizedAbsolutePath`, `getRelativePathFromDirectory`,
 * `containsPath`, `combinePaths`, `normalizePath`), so VAT's answer and TypeScript's cannot drift
 * apart, and `C:/x`, `C:\x`, `c:/x`, `//server/share/x` and a file URL are rooted on every platform,
 * as they are for tsc. `node:path` and `safePath` never touch a synthetic path: they read the working
 * directory and a platform's own idea of "absolute".
 *
 * TypeScript is imported as nothing here: the caller hands the functions in ({@link TsPathFunctions}),
 * which the vendored build exports on its namespace but not in its public declarations. The module
 * therefore loads in the worker and on the main thread alike, and in a fully served run, where no
 * TypeScript is loaded, nothing here is built.
 *
 * A stored answer is validated with no TypeScript loaded, so the classifiers over a root-relative
 * string are written here without it: {@link leavesRootWithoutTypeScript},
 * {@link parentDirectoryWithoutTypeScript}, {@link joinedWithoutTypeScript},
 * {@link isBelowWithoutTypeScript}, {@link joinedKeepingClimbs}, {@link normalizedKeepingClimbs} (the one "normalize, keep climbs" rule) and the case rule's one spelling,
 * {@link foldedBy}. They are the only hand-written root-relative path rules of the tsconfig and resolve
 * steps (no module of those two keeps its own parent-directory, join, containment or case-fold; the
 * workspace step spells its root `.` and keeps its own), and the real-tsc sweep holds each to
 * TypeScript's answer (`getRootLength`, `getDirectoryPath`, `combinePaths`, `isBelow`, `joinRelative`).
 *
 * `SYNTHETIC_ROOT` names a path, not a version: no question, answer, document or row holds it.
 */

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';

/**
 * What TypeScript sees as the root: no drive letter, no upper case, no `node_modules`, the same on every machine.
 * Two levels deep on purpose: TypeScript names the parent of a root directly under `/` as an empty base path,
 * so an `include` one level up (`../*.ts`) would match nothing and refuse as TS18003 instead of reaching outside the root.
 */
export const SYNTHETIC_ROOT = '/vat/vat-root';

/** TypeScript's own path functions, exactly as the vendored build defines them. */
export interface TsPathFunctions {
  /** Nonzero means rooted: `/`, `C:`, `C:/`, `C:\`, `//server/share`, `\\server\share`, a file URL. */
  getRootLength(path: string): number;
  /** A rooted `path` is kept and only normalized; otherwise it is joined to `currentDirectory`. */
  getNormalizedAbsolutePath(path: string, currentDirectory: string): string;
  /** Different roots: `to` is returned unchanged. */
  getRelativePathFromDirectory(from: string, to: string, ignoreCase: boolean): string;
  containsPath(parent: string, child: string, currentDirectory: string, ignoreCase: boolean): boolean;
  combinePaths(path: string, ...paths: string[]): string;
  normalizePath(path: string): string;
}

/** Path semantics at the synthetic root. */
export interface SyntheticPaths {
  /** The one definition of "absolute": `getRootLength(path) > 0`. */
  isRooted(path: string): boolean;
  /**
   * `getNormalizedAbsolutePath(entry, base)`. `base` must be under `SYNTHETIC_ROOT` (asserted), so the
   * working directory is never read. A rooted entry, synthetic or not, stays rooted.
   */
  resolve(base: string, entry: string): string;
  /** Root-relative when the rooted path is in the synthetic root (`''` is the root); undefined otherwise, and for a path that is not rooted. */
  inside(path: string): string | undefined;
  /**
   * `getRelativePathFromDirectory(SYNTHETIC_ROOT, normalizePath(path), ignoreCase)`; `path` must be rooted (asserted).
   * In the root: root-relative. Outside it under `/`: `..`-prefixed. Another root (drive, UNC, file URL): returned unchanged.
   */
  relative(path: string): string;
  /** `getRelativePathFromDirectory(base, path, ignoreCase)`, both rooted (asserted). */
  relativeToBase(base: string, path: string): string;
  /** `SYNTHETIC_ROOT` joined with a root-relative path. Asserts the input is root-relative and stays inside. */
  synthetic(relative: string): string;
  /** Root-relative `dir` joined with relative `rest` (`''` is the root); `..` climbs may leave the root. */
  joinRelative(dir: string, rest: string): string;
  /** Strictly below `directory` under the case rule. */
  isBelow(path: string, directory: string): boolean;
  /** A root-relative value leaves the root: rooted, or `..`, or starting `../`. */
  leavesRoot(relative: string): boolean;
  /** An outside root-relative path only the resolution of a package-name `extends` asks: `..` climbs then nothing, `node_modules`, `node_modules/@types` or `package.json`. */
  isResolutionProbe(relative: string): boolean;
  /** Whether a raw `paths` target begins with `${configDir}`, read from the raw text, never inferred from a substituted value. */
  isSubstituted(rawTarget: string): boolean;
  /** A raw `paths` target with a LEADING `${configDir}` replaced by `./`, as TypeScript's substitution does (an inner one stays); any other target unchanged. */
  withConfigDirAsHere(rawTarget: string): string;
}

const PACKAGE_JSON = 'package.json';
const NODE_MODULES = 'node_modules';
const NODE_MODULES_TYPES = `${NODE_MODULES}/@types`;
/** TypeScript's own spelling of the template it substitutes (`configDirTemplate`). */
const CONFIG_DIR_TEMPLATE = '${configDir}';

// Lexical on purpose: this classifies a string TypeScript's own relativization gave, never a path on disk,
// so there is nothing for a filesystem containment check to ask.
/** A root-relative value that is `..` or starts `../`. */
const CLIMB = /^\.\.(?:\/|$)/u;

/** @returns Whether a root-relative value is `..` or starts `../` */
function climbs(relative: string): boolean {
  return CLIMB.test(relative);
}

/** @returns `relative` without its leading `..` segments */
function withoutClimbs(relative: string): string {
  let rest = relative;
  while (climbs(rest)) rest = rest.slice(rest === '..' ? 2 : 3);
  return rest;
}

/** @returns Whether a character is a drive letter, as TypeScript's `isVolumeCharacter` says */
function isDriveLetter(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z');
}

/**
 * TypeScript's own `getRootLength(path) > 0`, read without loading TypeScript: a separator first
 * (`/x`, `\x`, `//server`), a drive (`C:/`, `C:\`, or `C:` alone), or `://` anywhere (a URL, as
 * `getEncodedRootLength` finds it). The sweep holds every shape to TypeScript's own answer.
 */
function isRootedWithoutTypeScript(path: string): boolean {
  const first = path.charAt(0);
  if (first === '/' || first === '\\') return true;
  if (isDriveLetter(first) && path.charAt(1) === ':' && (path.length === 2 || path.charAt(2) === '/' || path.charAt(2) === '\\')) return true;
  return path.includes('://');
}

/**
 * The one TypeScript-free classifier of a root-relative value: rooted or a `..` climb. It answers the
 * same as {@link SyntheticPaths.leavesRoot} (which asks TypeScript's `getRootLength`), so validating a
 * stored answer loads no TypeScript; the real-tsc sweep holds the two, and tsc, to one answer.
 *
 * @param relative - A root-relative value
 * @returns Whether it leaves the root
 */
export function leavesRootWithoutTypeScript(relative: string): boolean {
  return isRootedWithoutTypeScript(relative) || climbs(relative);
}

/**
 * The directory holding a root-relative path, TypeScript-free; `''` for a path in the root and for the root.
 *
 * @param path - A root-relative path, forward slashes
 * @returns Its directory
 */
export function parentDirectoryWithoutTypeScript(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * A root-relative directory joined with a relative path, TypeScript-free; the root is `''`.
 *
 * @param directory - A root-relative directory
 * @param rest - A relative path
 * @returns The joined path, not normalized
 */
export function joinedWithoutTypeScript(directory: string, rest: string): string {
  return directory === '' ? rest : `${directory}/${rest}`;
}

/**
 * A root-relative directory joined with a relative path and normalized, every `..` kept: a climb above
 * the root stays a climb, where TypeScript at the synthetic root stops at its `/` two levels up. It is how
 * a path option that leaves the root is spelled (the real root has its own depth, which the synthetic
 * one has not), so no answer that is stored holds it: such a config is root dependent and never stored.
 *
 * @param directory - A root-relative directory
 * @param rest - A relative path, forward slashes
 * @returns The normalized path; `''` for the root itself
 */
export function joinedKeepingClimbs(directory: string, rest: string): string {
  return normalizedKeepingClimbs(toForwardSlashAnyPlatform(joinedWithoutTypeScript(directory, rest)).split('/'));
}

/**
 * The one "normalize, keep climbs" rule: `.` and empty segments dropped, each `..` cancelling the
 * segment before it, and one that has nothing to cancel kept, so a climb above the start stays a climb.
 * {@link joinedKeepingClimbs}, `lexicalTargetOf` (`ts-imports.ts`) and the `-p` reader
 * (`tsconfig-invocations.ts`) all spell it through here.
 *
 * @param segments - Path segments, in order, none holding a separator
 * @returns The normalized path; `''` for the start itself
 */
export function normalizedKeepingClimbs(segments: readonly string[]): string {
  const kept: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..' && kept.length > 0 && kept.at(-1) !== '..') kept.pop();
    else kept.push(segment);
  }
  return kept.join('/');
}

/** The runs TypeScript's `toFileNameLowerCase` lower-cases: everything but `a-z`, digits, separators, and the three letters it leaves alone (`\u0130`, `\u0131`, `\u00DF`). */
const FILE_NAME_FOLDED_RUN = /[^\u0130\u0131\u00DFa-z0-9\\/:\-_. ]+/g;

/**
 * The case rule as a function of text: on a root that folds case, TypeScript's own `toFileNameLowerCase`
 * (ported, so nothing loads TypeScript; a test holds it to the vendored function), the text itself
 * otherwise. It is not `toLowerCase`: that one would fold `\u0130` into two characters, where TypeScript
 * keeps it. The one spelling of the rule, so every comparison of two names under one rule folds them alike.
 *
 * @param foldsCase - The recorded case rule of the root
 * @returns The folding function
 */
export function foldedBy(foldsCase: boolean): (text: string) => string {
  return foldsCase ? (text) => text.replaceAll(FILE_NAME_FOLDED_RUN, (run) => run.toLowerCase()) : (text) => text;
}

/**
 * A root's recorded case rule. The data stage probes every root once, before either step runs, so a root
 * with no recorded rule is a bug in the caller: a guessed rule would serve one root's answers under another's.
 *
 * @param rules - The recorded rules, by root id
 * @param root - The root's id
 * @returns The root's rule
 * @throws Error naming the root when no rule was recorded for it
 */
export function recordedFoldsCase(rules: ReadonlyMap<string, boolean>, root: string): boolean {
  const recorded = rules.get(root);
  if (recorded === undefined) throw new Error(`No case rule was recorded for root '${root}': the data stage probes every root before a step runs.`);
  return recorded;
}

/**
 * Whether a root-relative path lies strictly below a root-relative directory, TypeScript-free and
 * lexical: a path is below the root (`''`) unless it is the root, else below `directory/`. Both are
 * already spelled with forward slashes, as root-relative paths are everywhere here; this resolves
 * no segment, and the case rule is the caller's (fold both first).
 *
 * @param normalizedPath - A root-relative path
 * @param normalizedDirectory - A root-relative directory
 * @returns Whether the path is inside the directory, and not it
 */
export function isBelowWithoutTypeScript(normalizedPath: string, normalizedDirectory: string): boolean {
  if (normalizedPath === '') return false;
  return normalizedDirectory === '' || (normalizedPath.startsWith(normalizedDirectory) && normalizedPath.charAt(normalizedDirectory.length) === '/');
}

/**
 * Path semantics at the synthetic root, over TypeScript's own functions.
 *
 * @param ts - TypeScript's path functions (`TsFacade.internals`, or the loaded namespace)
 * @param foldsCase - The recorded case rule of the root
 * @returns The helpers
 */
export function syntheticPathsOf(ts: TsPathFunctions, foldsCase: boolean): SyntheticPaths {
  const isRooted = (path: string): boolean => ts.getRootLength(path) > 0;
  const inside = (path: string): string | undefined => {
    // A path that is not rooted is in no root: TypeScript would read it against the working directory.
    if (!isRooted(path)) return undefined;
    if (!ts.containsPath(SYNTHETIC_ROOT, path, SYNTHETIC_ROOT, foldsCase)) return undefined;
    return ts.getRelativePathFromDirectory(SYNTHETIC_ROOT, ts.normalizePath(path), foldsCase);
  };
  const assertRooted = (what: string, path: string): void => {
    if (!isRooted(path)) throw new Error(`${what}: '${path}' is not a rooted path.`);
  };
  const leavesRoot = (relative: string): boolean => isRooted(relative) || climbs(relative);
  return {
    isRooted,
    resolve(base, entry) {
      if (inside(base) === undefined) throw new Error(`resolve: the base '${base}' is not under ${SYNTHETIC_ROOT}.`);
      return ts.getNormalizedAbsolutePath(entry, base);
    },
    inside,
    relative(path) {
      assertRooted('relative', path);
      return ts.getRelativePathFromDirectory(SYNTHETIC_ROOT, ts.normalizePath(path), foldsCase);
    },
    relativeToBase(base, path) {
      assertRooted('relativeToBase', base);
      assertRooted('relativeToBase', path);
      return ts.getRelativePathFromDirectory(base, path, foldsCase);
    },
    synthetic(relative) {
      if (isRooted(relative) || climbs(relative)) throw new Error(`synthetic: '${relative}' is not root-relative and inside the root.`);
      return ts.normalizePath(ts.combinePaths(SYNTHETIC_ROOT, relative));
    },
    // Joined under the synthetic root, then made relative to it: `normalizePath` of a bare relative `a/..`
    // answers `a` (it reduces a rooted path correctly, and a relative one not).
    joinRelative: (dir, rest) => ts.getRelativePathFromDirectory(SYNTHETIC_ROOT, ts.normalizePath(ts.combinePaths(SYNTHETIC_ROOT, dir, rest)), foldsCase),
    isBelow: (path, directory) => ts.containsPath(directory, path, SYNTHETIC_ROOT, foldsCase) && !ts.containsPath(path, directory, SYNTHETIC_ROOT, foldsCase),
    leavesRoot,
    isResolutionProbe(relative) {
      const rest = withoutClimbs(relative);
      return rest === '' || rest === NODE_MODULES || rest === PACKAGE_JSON || rest === NODE_MODULES_TYPES;
    },
    isSubstituted: (rawTarget) => rawTarget.startsWith(CONFIG_DIR_TEMPLATE),
    withConfigDirAsHere: (rawTarget) => (rawTarget.startsWith(CONFIG_DIR_TEMPLATE) ? `./${rawTarget.slice(CONFIG_DIR_TEMPLATE.length)}` : rawTarget),
  };
}

/**
 * The root-relative path fields, the only ones the `output` rule and a rooted-value scan read. A caller
 * names a value `<document or table>.<field>`; every other field is verbatim user text, a message or
 * an identifier, which is scanned for the root as a prefix and never for a rooted value.
 *
 * No `tsconfig_*` relation is listed: the tsconfig reduce stores its document alone, and every row it
 * serves (`outDir`, `rootDir` and `baseUrl` of `tsconfig_configs` among them) is rebuilt from that
 * document, whose own fields are the ones scanned. A stored resolve answer's rows are listed below.
 */
export const ROOT_RELATIVE_PATH_FIELDS: ReadonlySet<string> = new Set([
  'document.options',
  'document.fileNames',
  'document.extends',
  'document.projectReferences.path',
  'document.outputs',
  'document.referenceOutputs',
  'ts_import_targets.target',
  'ts_program_files.path',
]);

/** The main thread's edge to the real root, built on the same functions. Never given to the worker. */
export interface RootEdge extends SyntheticPaths {
  /**
   * The first root place in a document or a row, described as `<field>: <value>`; undefined when none.
   * In a root-relative path field ({@link ROOT_RELATIVE_PATH_FIELDS}): any rooted value. In any string field:
   * the real root or the synthetic root as a path prefix, at the start of the value or after a quote,
   * space or `=`, and followed by a separator, a closing quote, a space or the end (so root `/app` does not match `src/app/page.tsx`).
   * The real root is matched in its forward-slash, backslash and `\\?\` long-path spellings, folded by the
   * case rule. A real root of `/` or a bare drive matches every rooted value: that only costs recomputes.
   */
  rootPlaceIn(values: Iterable<{ readonly field: string; readonly value: unknown }>): string | undefined;
}

/** Characters after which a root prefix may start inside a string. */
const BOUNDARY_BEFORE: readonly string[] = ['"', "'", ' ', '=', '`'] as const;
/** Characters that may end a root prefix beside a separator and the end: a message quotes the root, or follows it with a space. */
const BOUNDARY_AFTER: readonly string[] = ['"', "'", ' ', '`'] as const;

/** @returns Every string at or under a value: a string, the members of an array, the values of an object */
function* stringsIn(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const each of value) yield* stringsIn(each);
  else if (typeof value === 'object' && value !== null) for (const each of Object.values(value)) yield* stringsIn(each);
}

/**
 * @param text - A string, backslashes already separators
 * @param prefixes - Root spellings, without a trailing separator, already folded as `text` is
 * @returns Whether one starts `text` or follows a quote, space or `=`, and ends at a separator or the end
 */
function startsWithRoot(text: string, prefixes: readonly string[]): boolean {
  for (let at = 0; at <= text.length; at++) {
    if (at > 0 && !BOUNDARY_BEFORE.includes(text.charAt(at - 1))) continue;
    for (const prefix of prefixes) {
      if (!text.startsWith(prefix, at)) continue;
      const next = text.charAt(at + prefix.length);
      if (next === '/' || (prefix !== '' && (next === '' || BOUNDARY_AFTER.includes(next)))) return true;
    }
  }
  return false;
}

/** @returns `path` without its trailing `/` characters */
function withoutTrailingSeparators(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === '/') end--;
  return path.slice(0, end);
}

/**
 * The main thread's edge over a real root.
 *
 * @param ts - TypeScript's path functions
 * @param root - The real analysis root, absolute
 * @param foldsCase - The recorded case rule of the root
 * @returns The synthetic helpers plus the edge's own members
 */
export function rootEdgeOf(ts: TsPathFunctions, root: string, foldsCase: boolean): RootEdge {
  const paths = syntheticPathsOf(ts, foldsCase);
  const real = withoutTrailingSeparators(toForwardSlashAnyPlatform(root));
  const fold = foldedBy(foldsCase);
  const prefixes = [real, `//?/${real}`, SYNTHETIC_ROOT].map((each) => fold(each));
  return {
    ...paths,
    rootPlaceIn(values) {
      for (const { field, value } of values) {
        for (const text of stringsIn(value)) {
          if ((ROOT_RELATIVE_PATH_FIELDS.has(field) && paths.isRooted(text)) || startsWithRoot(fold(toForwardSlashAnyPlatform(text)), prefixes)) return `${field}: ${text}`;
        }
      }
      return undefined;
    },
  };
}
