/**
 * Whether a file's bytes may go into something shipped: the one answer for every command that copies a file, or predicts
 * a copy, so none judges a link and ships what it leads to.
 *
 * A file with no link on the way ships when the config names it. One reached through a link is judged by what git says of
 * the file the links lead to, whatever made them.
 */

import { basename, dirname, parse } from 'node:path';

import { isFsFaultError, linkResolutionFault } from '../../errors/fs-fault.js';
import { isLinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { namesGitFolder } from '../../name-fold.js';
import { issueLocation, safePath, toForwardSlash, toNfc } from '../../path-core.js';
import { linksOnTheWay, realpathNativeSync } from '../fs/link-following.js';
import { isWithinUnder } from '../fs/tree-change/link-chain.js';

import { lstatIdentity } from './git-case-collision.js';
import { clearedWithGitRoots, gitFolderOf, gitRepositoryOf } from './git-root.js';
import { runGit } from './git-run.js';
import type { GitTracker } from './git-tracker.js';
import { gitLsRecorded, type Recorded } from './git-utils.js';

/** Why a file may not ship, as its finding says it of the file. */
const REASONS = {
  ignored: 'a file git ignores',
  'ignored-link': 'a link git ignores',
  outside: 'outside the project',
  repository: 'in or through another repository',
  untracked: "a file that is not in git, nor among this project's own",
  git: "one of git's own files",
  submodule: 'a file of a submodule whose own repository is not there',
  'no-answer': 'a file git gave no answer about',
  unreadable: 'a file the system would not show',
} as const;
type Why = keyof typeof REASONS;
const IGNORED_LINK = 'ignored-link' satisfies Why;

/** What git can be asked about, where it is refused. */
const ASKED_IN_GIT: ReadonlySet<Why> = new Set(['untracked', 'submodule', 'no-answer']);

/**
 * Who names the path: the config by name or by a pattern, a document's text, a file of a plugin's own folder, a name VAT
 * itself looks for (`SKILL.md`, `plugin.json`), a plugin's `source:`, which names a folder, or an import from a package,
 * which a package manager may have made a link: where that leads is no path to write in the import.
 */
export type ShippingNamer = 'config' | 'package' | 'pattern' | 'document' | 'plugin' | 'fixed' | 'source';

export interface ShippingRefusal {
  readonly why: Why;
  readonly namedBy: ShippingNamer;
  /** The first link on the way, absolute, where one is why and not the path itself. */
  readonly link?: string;
  /** Whether that link is a folder on the way, and not the last name of the path. */
  readonly isLinkAbove?: true;
  /** Where the links lead, absolute. Left out where that is outside the project, whatever is why: it is nobody's business. */
  readonly leadsTo?: string;
  /** The folder to ask git in, absolute: the repository an untracked file is in, the submodule, or where git gave no answer. Left out as `leadsTo` is. */
  readonly askGitIn?: string;
}

/** The file to read, with every link on the way followed; or why it may not ship. */
export type ShippingAnswer = { readonly from: string } | ShippingRefusal;

export interface ShippingQuestion {
  /** The folder of the config, or the one a command was given: an untracked file ships from inside it alone. */
  readonly projectRoot: string;
  readonly namedBy: ShippingNamer;
  /** A listing already made, which spares another. The answer is the same without it. */
  readonly gitTracker?: GitTracker | undefined;
}

/** What git says of one repository, by absolute path. */
interface Listing {
  /** What the index has at each tracked path, and each path that is neither tracked nor ignored. */
  readonly files: ReadonlyMap<string, Recorded>;
  readonly hasSubmodules: boolean;
  /** The listed paths by a name that letter case and Unicode form do not change. Made when a path is not listed as spelled. */
  folded?: ReadonlyMap<string, readonly string[]>;
  /** Each folder that holds a listed path, and whether it holds a tracked file. Made when a path is not listed. */
  folders?: ReadonlyMap<string, boolean>;
  /** Of each path in neither list that was asked about: whether git ignores it, or undefined for no answer. */
  readonly ignored: Map<string, boolean | undefined>;
}
const listings = new Map<string, Listing | null>();
clearedWithGitRoots(listings);

const isIn = (path: string, folder: string): boolean => isWithinUnder(path, folder, 'posix');
const parentOf = (path: string): string => toForwardSlash(dirname(path));
const foldOf = (path: string): string => toNfc(path).toLowerCase();

/** The path with its folder as the disk names it: no other case, no short name, no link. */
const inRealFolder = (path: string): string => safePath.join(gitFolderOf(parentOf(path)), basename(path));

/** The repository a real folder is in, null for none, or undefined: its `.git` cannot be read. */
function repositoryOf(folder: string): string | null | undefined {
  try {
    return gitRepositoryOf(folder)?.real ?? null;
  } catch (error) {
    if (isFsFaultError(error) && error.faultClass === 'refused') return undefined;
    throw error;
  }
}

function listingOf(top: string): Listing | null {
  let listing = listings.get(top);
  if (listing === undefined) {
    const files = gitLsRecorded({ cwd: top, unreadable: { degrade: () => undefined } });
    listing = files && {
      files: new Map(files.map(({ path, recorded }) => [safePath.join(top, path), recorded])),
      hasSubmodules: files.some(({ recorded }) => recorded === 'submodule'),
      ignored: new Map(),
    };
    listings.set(top, listing);
  }
  return listing;
}

function foldedOf(listing: Listing): ReadonlyMap<string, readonly string[]> {
  if (listing.folded === undefined) {
    const folded = new Map<string, string[]>();
    for (const path of listing.files.keys()) {
      const alike = folded.get(foldOf(path));
      if (alike === undefined) folded.set(foldOf(path), [path]);
      else alike.push(path);
    }
    listing.folded = folded;
  }
  return listing.folded;
}

function foldersOf(listing: Listing): ReadonlyMap<string, boolean> {
  if (listing.folders === undefined) {
    const folders = new Map<string, boolean>();
    for (const [path, recorded] of listing.files) {
      const isTracked = recorded === 'file';
      // The folders above one already known are known too.
      for (let at = parentOf(path); folders.get(at) !== true && folders.get(at) !== isTracked && at !== parentOf(at); at = parentOf(at)) folders.set(at, isTracked);
    }
    listing.folders = folders;
  }
  return listing.folders;
}

/** The path as git lists it, which can differ in case or form from the disk's name for the same file; undefined when it is not listed. */
function listedName(path: string, listing: Listing): string | undefined {
  if (listing.files.has(path)) return path;
  const alike = foldedOf(listing).get(foldOf(path));
  const own = alike && lstatIdentity(path);
  if (own === undefined || own.ino === 0n) return undefined;
  return alike?.find((other) => {
    const its = lstatIdentity(other);
    return its?.dev === own.dev && its.ino === own.ino;
  });
}

/** Ask git once whether it ignores each of `paths`. One path can end the whole question, so then each half is asked by itself. */
function askIgnored(paths: readonly string[], top: string, ignored: Listing['ignored'], ...options: '--no-index'[]): void {
  if (paths.length === 0) return;
  // The disk can hold a name in the form no pattern is written in.
  const namesOf = (path: string): readonly string[] => [path, `${top}${toNfc(path.slice(top.length))}`];
  const { status, stdout } = runGit(['check-ignore', ...options, '-z', '--stdin'], { cwd: top, input: paths.flatMap(namesOf).join('\0'), trim: false });
  if (status === 128 && paths.length > 1) {
    const half = Math.ceil(paths.length / 2);
    askIgnored(paths.slice(0, half), top, ignored, ...options);
    askIgnored(paths.slice(half), top, ignored, ...options);
    return;
  }
  const answered = status === 0 || status === 1;
  const named = new Set(stdout.split('\0'));
  for (const path of paths) ignored.set(path, answered ? namesOf(path).some((name) => named.has(name)) : undefined);
}

/** The links on the way to a path and the file they lead to, each in its real folder, and the repositories that all of them are in. */
interface InRepositories {
  /** The project's own, then each nested in it on the way to the file. */
  readonly repositories: readonly string[];
  readonly links: readonly string[];
  readonly end: string;
  readonly isFolder: boolean;
}

/**
 * The repositories to ask about what is in the one at `nearest`: the outermost first, from the project's own. None above
 * that: a project is often itself in a folder the repository around it ignores. Undefined where one cannot be told.
 *
 * @param own - The project's repository, or its folder where it has none
 */
function repositoriesTo(nearest: string, own: string): readonly string[] | undefined {
  const repositories = [nearest];
  for (let top = nearest; !isIn(own, top);) {
    const outer = repositoryOf(parentOf(top));
    if (outer === undefined) return undefined;
    if (outer === null || (outer !== own && isIn(own, outer))) break;
    repositories.unshift(outer);
    top = outer;
  }
  return repositories;
}

/** The end by the name on disk, where git does not list it by the name asked. */
function nameOnDisk(end: string, listing: Listing): string {
  if (listing.files.has(end)) return end;
  try {
    return realpathNativeSync(end, parse(end).root);
  } catch (error) {
    linkResolutionFault(error);
    return end;
  }
}

/** A path git is asked about, and the repositories to ask in turn. */
interface Asked {
  readonly path: string;
  readonly as: 'file' | 'folder' | 'link';
  readonly repositories: readonly string[];
}

/** What git says of a path, and the repository that says it; for a submodule without a repository, its folder. Where one says untracked, the next one in is asked. */
interface Standing {
  readonly is: 'tracked' | 'untracked' | 'ignored' | 'submodule' | 'no-answer';
  readonly in: string;
}

/** The submodule of the repository at `top` that holds the path. */
function submoduleOf({ path, as }: Asked, top: string, listing: Listing): string | undefined {
  if (!listing.hasSubmodules) return undefined;
  for (let at = as === 'folder' ? path : parentOf(path); at !== top && isIn(at, top); at = parentOf(at)) {
    const listed = listedName(at, listing);
    if (listed !== undefined && listing.files.get(listed) === 'submodule') return at;
  }
  return undefined;
}

/** What one repository's listing says of a path by its name on disk; undefined where git has to be asked whether it ignores it. */
function heldBy(asked: Asked, name: string, top: string, listing: Listing): Standing | undefined {
  const untracked: Standing = { is: 'untracked', in: top };
  const submodule = submoduleOf(asked, top, listing);
  if (submodule !== undefined) return asked.repositories.includes(submodule) ? untracked : { is: 'submodule', in: submodule };
  if (asked.as === 'folder') return foldersOf(listing).get(name) === true ? { is: 'tracked', in: top } : undefined;
  const listed = listedName(name, listing);
  const recorded = listed === undefined ? undefined : listing.files.get(listed);
  if (recorded === 'file' || (recorded === 'link' && asked.as === 'link')) return { is: 'tracked', in: top };
  return recorded === 'untracked' ? untracked : undefined;
}

/** What the repository at `top` says of each path: the paths no listing holds are one question to git. */
function answersIn(top: string, all: readonly Asked[]): Standing[] {
  const listing = listingOf(top);
  if (listing === null) return all.map(() => ({ is: 'no-answer', in: top }));
  const named = all.map((asked) => {
    const name = asked.as === 'link' ? asked.path : nameOnDisk(asked.path, listing);
    return { name, held: heldBy(asked, name, top, listing) };
  });
  const unknown = new Set(named.filter(({ name, held }) => held === undefined && !listing.ignored.has(name)).map(({ name }) => name));
  // Git calls a file tracked where its index still holds a folder, a link or a submodule of that name, unless it is asked without the index.
  const { replaced = [], others = [] } = Object.groupBy(unknown, (name) => (foldersOf(listing).has(name) || listing.files.has(name) ? 'replaced' : 'others'));
  askIgnored(others, top, listing.ignored);
  askIgnored(replaced, top, listing.ignored, '--no-index');
  return named.map(({ name, held }) => {
    if (held !== undefined) return held;
    const isIgnored = listing.ignored.get(name);
    if (isIgnored === undefined) return { is: 'no-answer', in: top };
    return { is: isIgnored ? 'ignored' : 'untracked', in: top };
  });
}

/** What git says of each path: the first of its repositories to track or ignore it decides, and each is asked once about all of them. */
function standingsOf(all: readonly Asked[]): ReadonlyMap<Asked, Standing> {
  const standings = new Map<Asked, Standing>();
  let open = all;
  let depth = 0;
  while (open.length > 0) {
    for (const [top, here] of Map.groupBy(open, ({ repositories }) => repositories[depth] ?? '')) {
      for (const [nth, answer] of answersIn(top, here).entries()) {
        const asked = here[nth];
        if (asked !== undefined && (answer.is !== 'untracked' || depth === asked.repositories.length - 1)) standings.set(asked, answer);
      }
    }
    open = open.filter((asked) => !standings.has(asked));
    depth += 1;
  }
  return standings;
}

/** Whether a path passes git's own folder, from the project's. */
function isGits(path: string, folder: string): boolean {
  return toForwardSlash(safePath.relative(folder, path)).split('/').some(namesGitFolder);
}

/** The project's real folder, and its repository, or that folder where it has none. */
function projectOf(projectRoot: string): { readonly folder: string; readonly own: string } {
  const folder = gitFolderOf(projectRoot);
  return { folder, own: repositoryOf(folder) ?? folder };
}

/** What is known before git is asked about the file: why it may not ship, or where to ask. Neither for one that ships. */
interface Place {
  readonly why?: Why;
  readonly ask?: InRepositories;
}

function placeOf(links: readonly string[], end: string, isFolder: boolean, { namedBy, gitTracker, projectRoot }: ShippingQuestion): Place {
  const { folder, own } = projectOf(projectRoot);
  if ([...links, end].some((path) => isGits(path, folder))) return { why: 'git' };
  if (links.length === 0 && namedBy !== 'document') return {};
  const nearest = repositoryOf(isFolder ? end : parentOf(end));
  const tops = links.map((link) => repositoryOf(parentOf(link)));
  if (nearest === undefined || tops.includes(undefined)) return { why: 'no-answer' };
  if (tops.some((top) => top !== nearest)) return { why: isIn(end, own) ? 'repository' : 'outside' };
  if (nearest === null) return [...links, end].every((path) => isIn(path, folder)) ? {} : { why: 'outside' };
  // The listing is of the project's repository, which is asked first; where another holds the file too, that one may be next.
  if (links.length === 0 && nearest === own && isIn(end, folder) && gitTracker?.lists(end) === true) return {};
  const repositories = repositoriesTo(nearest, own);
  return repositories === undefined ? { why: 'no-answer' } : { ask: { repositories, links, end, isFolder } };
}

/**
 * Whether a link is one the project was opened through, which nobody judges: it is on the way to the project as given, or
 * it is no part of the project's repository and leads to the project's folder or one above it, as another name for it does.
 */
function isWayToProject(link: string, projectRoot: string): boolean {
  const { folder, own } = projectOf(projectRoot);
  if (isIn(link, folder)) return false;
  if (!isIn(link, own) && isIn(folder, realpathNativeSync(link, parse(link).root))) return true;
  const root = safePath.resolve(projectRoot);
  return linksOnTheWay(root, parse(root).root)?.links.some((opened) => inRealFolder(opened) === link) === true;
}

/** A path on its way to an answer. */
interface Placed {
  readonly from: string;
  /** The first link on the way that is judged, as it is written. */
  readonly link: string | undefined;
  /** The file the links lead to; undefined where that is not known. */
  readonly end: string | undefined;
  readonly place: Place;
}

function placed(path: string, question: ShippingQuestion): Placed {
  const written = safePath.resolve(path);
  const refused = (why: Why, link?: string): Placed => ({ from: written, link, end: undefined, place: { why } });
  try {
    const root = safePath.resolve(question.projectRoot);
    const way = linksOnTheWay(written, isIn(written, root) ? root : parse(written).root);
    if (way === undefined) return { from: written, link: undefined, end: undefined, place: {} };
    const links = way.links.map((link) => ({ link, real: inRealFolder(link) })).filter(({ real }) => !isWayToProject(real, question.projectRoot));
    const link = links[0]?.link;
    const end = way.isFolder ? gitFolderOf(way.end) : inRealFolder(way.end);
    return { from: link === undefined ? written : way.end, link, end, place: placeOf(links.map(({ real }) => real), end, way.isFolder, question) };
  } catch (error) {
    if (isLinkChainRefusedError(error)) return refused('outside', written);
    // A defect is thrown on; what the system refused is the answer.
    linkResolutionFault(error);
    return refused('unreadable');
  }
}

/** What git is asked of a place: first the end, then each link on the way, for a document that names it. */
function askedOf({ repositories, links, end, isFolder }: InRepositories, namedBy: ShippingNamer): readonly Asked[] {
  const named = namedBy === 'document' ? links : [];
  return [{ path: end, as: isFolder ? 'folder' : 'file', repositories }, ...named.map((path): Asked => ({ path, as: 'link', repositories }))];
}

/** Why a file git was asked about may not ship, and the folder to ask git in. */
function refusedStanding({ repositories, end, isFolder }: InRepositories, standing: Standing, links: readonly Standing[], projectRoot: string): { why: Why; askGitIn: string } | undefined {
  const refusal = ({ is, in: askGitIn }: Standing): { why: Why; askGitIn: string } | undefined => (is === 'tracked' ? undefined : { why: is, askGitIn });
  const { folder, own } = projectOf(projectRoot);
  // An uncommitted file is the project's own in its folder, unless a repository nested in the project's holds it.
  const isOwn = standing.is === 'untracked' && !isFolder && isIn(end, folder) && repositories.at(-1) === own;
  if (!isOwn && standing.is !== 'tracked') return refusal(standing);
  // Whoever has the project has no ignored link, so a document cannot name one.
  const link = links.find(({ is }) => is === 'ignored' || is === 'no-answer');
  return link?.is === 'ignored' ? { why: IGNORED_LINK, askGitIn: link.in } : link && refusal(link);
}

/**
 * {@link whetherShips} of many paths, in their order. Git lists each repository once, and is asked once about every file
 * that is in no list, however many paths there are.
 *
 * @param paths - Absolute, as written
 */
export function whetherEachShips(paths: readonly string[], question: ShippingQuestion): ShippingAnswer[] {
  const { namedBy, projectRoot } = question;
  const all = paths.map((path) => {
    const at = placed(path, question);
    return { path, at, asked: at.place.ask === undefined ? [] : askedOf(at.place.ask, namedBy) };
  });
  const standings = standingsOf(all.flatMap(({ asked }) => asked));
  return all.map(({ path, at: { from, link, end, place }, asked }): ShippingAnswer => {
    const [standing, ...links] = asked.flatMap((each) => standings.get(each) ?? []);
    const refused = place.ask && standing ? refusedStanding(place.ask, standing, links, projectRoot) : place.why && { why: place.why, askGitIn: end && parentOf(end) };
    if (refused === undefined) return { from };
    const { why, askGitIn } = refused;
    // A path the project's own text holds is no secret, and where a link leads outside the project is one.
    const isShown = end !== undefined && (link === undefined || isIn(end, projectOf(projectRoot).own));
    return {
      why,
      namedBy,
      ...(link !== undefined && { link }),
      ...(link !== undefined && link !== safePath.resolve(path) && { isLinkAbove: true }),
      ...(link !== undefined && isShown && { leadsTo: end }),
      ...(isShown && askGitIn !== undefined && ASKED_IN_GIT.has(why) && { askGitIn }),
    };
  });
}

/**
 * The file whose bytes may go into something shipped under the name `path`, or why none may. A path that leads to nothing
 * is given back: its caller says it is missing.
 *
 * The first question about a repository lists it, and a file that no list holds costs one `git check-ignore`. Both are kept.
 *
 * @param path - Absolute, as written
 */
export function whetherShips(path: string, question: ShippingQuestion): ShippingAnswer {
  const [answer] = whetherEachShips([path], question);
  if (answer === undefined) throw new TypeError(`No answer for ${path}`);
  return answer;
}

const PUT_THE_FILE_THERE = 'Put the file itself where the link is.';
const POINT_SOURCE = 'Point `source:` at a folder whose files are committed.';
const REMOVE_LINK = 'Remove the link. If the file is meant to ship,';
const LINK_TO_DEST = 'under `files:`; a document then links to its `dest:`.';
const COPY_IT_IN = 'Have your build copy the file into the project, and name the copy instead of the link.';
const NARROW_PATTERN = 'Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.';

/** What to do about a file kept out for where it is: `end` is where a link leads in the project, undefined outside it. */
const MOVE_IT: Readonly<Record<ShippingNamer, (end: string | undefined) => string>> = {
  config: (end) => (end === undefined
    ? COPY_IT_IN
    : `Name \`${end}\` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.`),
  package: () => COPY_IT_IN,
  pattern: () => NARROW_PATTERN,
  document: (end) => (end === undefined ? `${REMOVE_LINK} have your build copy it into the project and add the copy ${LINK_TO_DEST}` : `${REMOVE_LINK} add \`${end}\` ${LINK_TO_DEST}`),
  plugin: (end) => MOVE_IT.document(end),
  fixed: () => PUT_THE_FILE_THERE,
  source: () => POINT_SOURCE,
};

/** What to do about a file or folder of git's own. Never to remove it: it is some repository's history. */
const LEAVE_GIT_OUT: Readonly<Record<ShippingNamer, string>> = {
  config: 'Remove the entry that names it.',
  package: 'Remove the import.',
  pattern: 'Narrow the pattern so it does not match it.',
  document: 'Remove the link to it.',
  plugin: "Leave it out with the plugin's `exclude:`.",
  fixed: PUT_THE_FILE_THERE,
  source: POINT_SOURCE,
};

/** What to do about a refusal, in which each path is as it is shown. */
function remedyOf({ why, namedBy, link, isLinkAbove }: ShippingRefusal, end?: string, askGitIn?: string): string {
  if (why === 'git') return `Git's own files never ship. ${LEAVE_GIT_OUT[namedBy]}`;
  if (namedBy === 'fixed' && isLinkAbove) return `The link is the folder \`${link ?? ''}\`. Use the real path, or put the whole folder where the link is.`;
  if (ASKED_IN_GIT.has(why) && askGitIn === undefined) return MOVE_IT[namedBy](undefined);
  switch (why) {
    case 'no-answer': return `Make \`git status\` work in \`${askGitIn ?? ''}\`. If its \`.git\` is a file that leads nowhere, as in a copy of a worktree or a submodule, leave that file out of the copy.`;
    case 'submodule': return `Run \`git submodule update --init ${askGitIn ?? ''}\`. If its files are now this project's own, run \`git rm --cached ${askGitIn ?? ''}\`, then \`git add ${askGitIn ?? ''}\`.`;
    case 'unreadable': return 'Fix the permissions on the way to it.';
    case IGNORED_LINK: return `Link to \`${end ?? ''}\` itself.`;
    case 'untracked': return namedBy === 'source' ? POINT_SOURCE : `Add it to git in \`${askGitIn ?? ''}\`.`;
    case 'ignored': return link === undefined ? 'Add it under `files:` and link to its `dest:`, or remove the link.' : MOVE_IT[namedBy](end);
    case 'outside':
    case 'repository': return MOVE_IT[namedBy](end);
  }
}

/** What is said of a refused path after its name. */
interface ShippingRefusalWords {
  /** What it is: where a link leads, and why that is not to be had. */
  readonly is: string;
  /** What to do for the file to ship. */
  readonly remedy: string;
}

/** Where a link leads that leads out of the project: never by its path. */
const leadsOut = (why: Why, called: string): string => (why === 'outside' ? called : `outside the project, to ${called}`);

/** The words for a refusal, for a caller that says for itself what comes of it. */
export function shippingRefusalWords(refusal: ShippingRefusal, locationRoot: string): ShippingRefusalWords {
  const { why, namedBy, link, leadsTo, askGitIn } = refusal;
  const shown = (path: string | undefined): string | undefined => path && shownIn(path, locationRoot);
  const end = shown(leadsTo);
  const isUncommitted = namedBy === 'source' && (why === 'ignored' || why === 'untracked');
  const called = isUncommitted ? 'a folder git tracks no file in' : REASONS[why];
  const inProject = why === 'outside' ? 'through a folder outside the project' : called;
  const leads = end === undefined ? leadsOut(why, called) : `to ${end}, ${inProject}`;
  const reached = why === IGNORED_LINK ? 'reached by a symbolic link that git ignores, which nobody else has' : `reached by a symbolic link that leads ${leads}`;
  return { is: link === undefined ? called : reached, remedy: remedyOf(link === undefined ? refusal : { ...refusal, link: shownIn(link, locationRoot) }, end, shown(askGitIn)) };
}

const shownIn = (path: string, locationRoot: string): string => issueLocation(path, gitFolderOf(locationRoot)) || '.';
const NOT_SHIPPED = 'so it does not ship.';

/** What a refusal says of the path it is about, which its caller names first: where a link leads, why that may not ship, and what to do. */
export function shippingRefusalText(refusal: ShippingRefusal, locationRoot: string): string {
  const { is, remedy } = shippingRefusalWords(refusal, locationRoot);
  return `is ${is}, ${NOT_SHIPPED} ${remedy}`;
}

/** One finding about refused files: the path it names, absolute, and what it says of that. */
interface ShippingFinding {
  readonly path: string;
  readonly text: string;
}

/** Through one link, more files than this are one finding. */
const FEW = 5;

/** The `.git` a path as named is in, or is. */
function gitFolderOn(path: string, locationRoot: string): string {
  const parts = toForwardSlash(safePath.relative(locationRoot, path)).split('/');
  return safePath.join(locationRoot, ...parts.slice(0, parts.findIndex(namesGitFolder) + 1));
}

/**
 * What to say of files one pattern, one plugin's folder or one config names: each once, but for a folder of git's own, which
 * is named in place of what it holds, and for many files through one link, where the first stands for all.
 *
 * @param refused - Each file as named, absolute
 */
export function shippingFindings(refused: readonly { readonly path: string; readonly refusal: ShippingRefusal }[], locationRoot: string): ShippingFinding[] {
  const isFound = ({ namedBy }: ShippingRefusal): boolean => namedBy === 'pattern' || namedBy === 'plugin';
  const isGitFolder = (refusal: ShippingRefusal): boolean => refusal.why === 'git' && refusal.link === undefined && isFound(refusal);
  const alike = Map.groupBy(refused, ({ path, refusal }) => {
    if (isGitFolder(refusal)) return gitFolderOn(path, locationRoot);
    return isFound(refusal) && refusal.link !== undefined ? `${refusal.why} ${refusal.link}` : path;
  });
  return [...alike].flatMap(([key, files]) => {
    const each = files.map(({ path, refusal }) => ({ path, text: shippingRefusalText(refusal, locationRoot) }));
    const [first] = files;
    if (first === undefined) return [];
    if (isGitFolder(first.refusal)) return [{ path: key, text: `is git's own, ${NOT_SHIPPED} ${remedyOf(first.refusal)}` }];
    if (files.length <= FEW || first.refusal.link === undefined) return each;
    const through = shownIn(first.refusal.link, locationRoot);
    return each.slice(0, 1).map(({ path, text }) => ({ path, text: `${text} The same goes for ${String(files.length - 1)} more files through the link ${through}.` }));
  });
}
