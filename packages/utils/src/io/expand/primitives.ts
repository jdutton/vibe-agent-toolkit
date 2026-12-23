/**
 * The one place VAT hands a pattern to the `glob` library, and the only module that imports it. The
 * library walks with the functions it is given, so every listing and look it makes is one of our fs
 * primitives: counted, timed and placed like any other.
 *
 * It fills in Node's own function for any that is missing, without a word, and that call would then go
 * uncounted. So {@link CountedFs} requires all nine, the ones no option of ours reaches included. Of
 * those, a realpath is refused: it would follow a link nothing has examined ({@link neverAsked}).
 */

import type { Stats } from 'node:fs';

import { type FSOption, Glob, glob } from 'glob';

import { compareCodeUnits } from '../../compare-code-units.js';
import { fsFaultOf, isUnresolvableLinkError } from '../../errors/errno-table.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { followedStat } from '../fs/link-following.js';
import { lstat, lstatSync, readdir, readdirSync, readlink, readlinkSync } from '../fs/primitives.js';
import { withGivenRoot } from '../place/root-store.js';

type LibraryPromises = NonNullable<FSOption['promises']>;

/** Every function the library may call, each one required. */
type CountedFs = Required<Pick<FSOption, 'lstatSync' | 'readdir' | 'readdirSync' | 'readlinkSync' | 'realpathSync'>> & {
  readonly promises: Required<Pick<LibraryPromises, 'lstat' | 'readdir' | 'readlink' | 'realpath'>>;
};

/** What the library was refused and says nothing about: it goes on as if the directory were empty. */
class Refusals {
  readonly #byPath = new Map<string, unknown>();

  /**
   * Keep `error`, unless it says only that nothing is there: an absent path, a file where a directory
   * was looked for, a link that resolves to nothing.
   */
  note(path: string, error: unknown): void {
    if (!isUnresolvableLinkError(error) && !this.#byPath.has(path)) this.#byPath.set(path, error);
  }

  /**
   * The errors kept, one a path. Listings answer in any order, so by path: the same tree always gives
   * the same answer, on Windows too, where the library's `\` sorts after the letters `/` sorts before.
   */
  inOrder(): unknown[] {
    return [...this.#byPath].toSorted(([a], [b]) => compareCodeUnits(toForwardSlash(a), toForwardSlash(b))).map(([, error]) => error);
  }
}

/**
 * What {@link expandFilePattern} does with a path the pattern needs that is there and the system will
 * not show: throw, or go on with the files it can reach and hand over each error. A caller that goes
 * on reports each one: its answer is short of the files beneath that path.
 */
export type UnreadablePathRuling = 'refuse' | { readonly degrade: (error: unknown) => void };

/**
 * Stands where the library's realpath would. It asks for one only for the `realpath` and `follow`
 * options, which are never passed. Were that to change, this is noted like a refusal and thrown.
 */
function neverAsked(path: string): never {
  throw new Error(`the glob library asked for the real path of ${path}, which no option given to it needs`);
}

/** Our counted functions in the library's shape, `look` its look at a path, each telling `refusals` what it was refused. */
function countedFs(refusals: Refusals, look: (path: string) => Promise<Stats>): CountedFs {
  const noted = <T>(call: (path: string) => T) => (path: string): T => {
    try {
      return call(path);
    } catch (error: unknown) {
      refusals.note(path, error);
      throw error;
    }
  };
  const notedLater = <T>(call: (path: string) => Promise<T>) => async (path: string): Promise<T> => {
    try {
      return await call(path);
    } catch (error: unknown) {
      refusals.note(path, error);
      throw error;
    }
  };
  const list = notedLater((path) => readdir(path, { withFileTypes: true }));
  return {
    lstatSync: noted((path) => lstatSync(path)),
    readdir: (path, _options, done) => {
      list(path).then((entries) => done(null, entries), done);
    },
    readdirSync: noted((path) => readdirSync(path, { withFileTypes: true })),
    readlinkSync: noted(readlinkSync),
    realpathSync: noted(neverAsked),
    promises: {
      lstat: notedLater(look),
      readdir: list,
      readlink: notedLater(readlink),
      realpath: notedLater(neverAsked),
    },
  };
}

/**
 * The files in `directory` that `pattern` names, whether or not git ignores them. For the files that
 * belong to a project, by its ignore rules, use `crawlDirectory` (`./crawl`).
 *
 * The matching is the `glob` library's. A name or a `*` goes through a linked directory; `**` mostly
 * does not, by the library's own rule, nor into `directory` itself unless `throughLink`. A link is itself answered as a file, whatever it leads to. A
 * backslash escapes the character after it on every system, so a pattern separates with `/`. Letter
 * case is ignored on macOS and Windows.
 *
 * Its calls are placed against `directory`, as a crawl's are against its base.
 *
 * @param pattern - The pattern: relative to `directory`, or absolute
 * @param options.directory - The directory to look in. An absent one, or a file, holds nothing
 * @param options.dotFiles - Whether `*` and `**` match a name that starts with a dot
 * @param options.throughLink - Whether `**` enters `directory` when that is a link. The paths found name the link all the same
 * @param options.unreadable - `'refuse'` to throw on a directory or file the pattern needs and the
 *   system will not show, or `{ degrade }` to be handed each such error, one a path in path order
 * @returns The paths relative to `directory`, forward-slashed, directories left out, in code-unit order
 * @throws the file-system error, unchanged (`fsFaultOf` gives its class), under `'refuse'`: of several,
 *   the one whose path sorts first
 */
export async function expandFilePattern(
  pattern: string,
  options: { readonly directory: string; readonly dotFiles: boolean; readonly throughLink: boolean; readonly unreadable: UnreadablePathRuling },
): Promise<string[]> {
  const refusals = new Refusals();
  const found = await withGivenRoot(options.directory, () =>
    glob(pattern, globOptions(options.directory, options.dotFiles, refusals, options.throughLink ? lookThrough(options.directory) : lstat)),
  );
  for (const error of refusals.inOrder()) {
    // Anything but a file-system error is a defect here, whatever the caller does with a refusal.
    if (options.unreadable === 'refuse' || fsFaultOf(error) === undefined) throw error;
    options.unreadable.degrade(error);
  }
  return found.toSorted(compareCodeUnits);
}

/**
 * A look at a path that, of `directory` alone, sees what a link leads to: the library then takes it for the
 * directory it is, and still names everything by it. Its real path instead would move a `..` in the
 * pattern, and what an absolute one is relative to.
 */
function lookThrough(directory: string): (path: string) => Promise<Stats> {
  return async (path) => {
    const followed = safePath.relative(directory, path) === '' ? await followedStat(path, path) : undefined;
    return followed ?? (await lstat(path));
  };
}

/** The library's options for one pattern in one directory: the same for finding files and for {@link filePatternReach}. */
function globOptions(directory: string, dotFiles: boolean, refusals: Refusals, look: (path: string) => Promise<Stats>) {
  return { cwd: directory, dot: dotFiles, nodir: true, absolute: false, posix: true, fs: countedFs(refusals, look) } as const;
}

type GlobPattern = Glob<{ readonly cwd: string }>['patterns'][number];

/** Whether {@link expandFilePattern} could answer with the path, or with one beneath it. */
type PatternReach = (path: string) => boolean;

/**
 * Where the files a pattern names can be, for a caller that watches them: a path the pattern cannot
 * match, nor match anything beneath, need not be watched. It reads nothing, so a directory name the
 * pattern matches whole counts, and what a link leads to is a path of its own.
 *
 * @param pattern - As {@link expandFilePattern}
 * @param options - As {@link expandFilePattern}
 * @returns Tells it of a path relative to `directory`, forward-slashed
 */
export function filePatternReach(pattern: string, options: { readonly directory: string; readonly dotFiles: boolean }): PatternReach {
  const directory = toForwardSlash(safePath.resolve(options.directory));
  const { patterns, nocase } = new Glob(pattern, globOptions(directory, options.dotFiles, new Refusals(), lstat));
  const spelled = (name: string): string => (nocase ? name.normalize('NFKD').toLowerCase() : name.normalize('NFKD'));

  const reaches = (from: GlobPattern | null, names: readonly string[]): boolean => {
    const [name, ...below] = names;
    if (name === undefined) return true;
    if (from === null) return false;
    const part = from.pattern();
    if (part === '.') return reaches(from.rest(), names);
    if (typeof part === 'string') return spelled(part) === spelled(name) && reaches(from.rest(), below);
    if (typeof part === 'object') return part.test(name) && reaches(from.rest(), below);
    // `**`: no directory, or this one and any below it.
    return (from.hasMore() && reaches(from.rest(), names)) || ((options.dotFiles || !name.startsWith('.')) && reaches(from, below));
  };

  return (path) =>
    patterns.some((from) => {
      const root = from.root();
      if (root === '') return reaches(from, toForwardSlash(path).split('/'));
      const whole = safePath.join(directory, path);
      return spelled(whole).startsWith(spelled(root)) && reaches(from.rest(), toForwardSlash(whole.slice(root.length)).split('/'));
    });
}
