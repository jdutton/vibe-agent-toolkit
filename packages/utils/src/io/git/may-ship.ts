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
import { linksOnTheWay, type LinksOnTheWay, realpathNativeSync } from '../fs/link-following.js';
import { isWithinUnder } from '../fs/tree-change/link-chain.js';

import { lstatIdentity } from './git-case-collision.js';
import { clearedWithGitRoots, gitFolderOf, gitRepositoryOf } from './git-root.js';
import { runGit } from './git-run.js';
import type { GitTracker } from './git-tracker.js';
import { gitLsRecorded } from './git-utils.js';

/** Why a file may not ship, as its finding says it of the file. */
const REASONS = {
  ignored: 'a file git ignores',
  'ignored-link': 'a link git ignores',
  outside: 'outside the project',
  repository: 'in or through another repository',
  untracked: "a file that is not in git, nor among this project's own",
  git: "one of git's own files",
  'no-answer': 'a file git gave no answer about',
  unreadable: 'a file the system would not show',
} as const;
type Why = keyof typeof REASONS;
const IGNORED_LINK = 'ignored-link' satisfies Why;

/**
 * Who names the path: the config by name or by a pattern, a document's text, a file of a plugin's own folder, a name VAT
 * itself looks for (`SKILL.md`, `plugin.json`), or a plugin's `source:`, which names a folder.
 */
export type ShippingNamer = 'config' | 'pattern' | 'document' | 'plugin' | 'fixed' | 'source';

export interface ShippingRefusal {
  readonly why: Why;
  readonly namedBy: ShippingNamer;
  /** The first link on the way, absolute, where one is why and not the path itself. */
  readonly link?: string;
  /** Where the links lead, absolute. Left out for a file outside the project: that is nobody's business. */
  readonly leadsTo?: string;
  /** The folder to ask git in, absolute: the repository an untracked file is in, or where git gave no answer. */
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
  /** Each tracked file, and each that is neither tracked nor ignored: whether it is a tracked file. */
  readonly files: ReadonlyMap<string, boolean>;
  /** The listed paths by a name that letter case and Unicode form do not change. Made when a path is not listed as spelled. */
  folded?: ReadonlyMap<string, readonly string[]>;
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
    listing = files && { files: new Map(files.map(({ path, isRecordedFile }) => [safePath.join(top, path), isRecordedFile])), ignored: new Map() };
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

/** The links on the way to a path and the file they lead to, each in its real folder, all in the repository at `top`. */
interface InRepository {
  readonly top: string;
  readonly links: readonly string[];
  readonly end: string;
  readonly isFolder: boolean;
  readonly around: readonly Nesting[];
}

/** A repository around another, and that other's folder in it. */
interface Nesting {
  readonly outer: string;
  readonly nested: string;
}

/**
 * Each repository around the one at `top`, nearest first, up to and including the project's own; undefined where one cannot
 * be told. None above the project's own: a project is often itself in a folder the repository around it ignores.
 */
function repositoriesAround(top: string, projectFolder: string): readonly Nesting[] | undefined {
  const own = repositoryOf(projectFolder) ?? projectFolder;
  const around: Nesting[] = [];
  for (let nested = top; !isIn(own, nested);) {
    const outer = repositoryOf(parentOf(nested));
    if (outer === undefined) return undefined;
    if (outer === null || (outer !== own && isIn(own, outer))) break;
    around.push({ outer, nested });
    nested = outer;
  }
  return around;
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

/** Whether git lists a file beneath `folder`, or a tracked one. */
function holdsListed(folder: string, { files }: Listing, which: 'any' | 'tracked'): boolean {
  const inside = `${folder}/`;
  for (const [file, isTracked] of files) if ((isTracked || which === 'any') && toForwardSlash(file).startsWith(inside)) return true;
  return false;
}

function askAbout(places: readonly InRepository[], namedBy: ShippingNamer): void {
  const unlisted = new Map<string, Set<string>>();
  const ask = (top: string, pathsIn: (listing: Listing) => readonly string[]): void => {
    const listing = listingOf(top);
    if (listing === null) return;
    const asked = unlisted.get(top) ?? new Set();
    unlisted.set(top, asked);
    for (const path of pathsIn(listing)) if (!listing.ignored.has(path)) asked.add(path);
  };
  for (const { top, links, end, isFolder, around } of places) {
    for (const { outer, nested } of around) ask(outer, () => [nested]);
    ask(top, (listing) => [...(namedBy === 'document' ? links : []), nameOnDisk(end, listing)].filter((path) => isFolder || listedName(path, listing) === undefined));
  }
  for (const [top, paths] of unlisted) {
    const listing = listingOf(top);
    if (listing === null) continue;
    // Git calls a file tracked where its index still holds a folder of that name, unless it is asked without the index.
    const { replaced = [], others = [] } = Object.groupBy(paths, (path) => (holdsListed(path, listing, 'any') ? 'replaced' : 'others'));
    askIgnored(others, top, listing.ignored);
    askIgnored(replaced, top, listing.ignored, '--no-index');
  }
}

type Standing = 'tracked' | 'untracked' | 'ignored' | 'no-answer';

/** What git says of a path {@link askAbout} asked about. */
function standingOf(path: string, isFolder: boolean, listing: Listing): Standing {
  if (isFolder && holdsListed(path, listing, 'tracked')) return 'tracked';
  const listed = isFolder ? undefined : listedName(path, listing);
  if (listed !== undefined) return listing.files.get(listed) === true ? 'tracked' : 'untracked';
  const ignored = listing.ignored.get(path);
  if (ignored === undefined) return 'no-answer';
  return ignored ? 'ignored' : 'untracked';
}

/** What the repositories around the file's own say of its folder: ignored by one is ignored. A submodule is in each one's index, so it is not. */
function whyRefusedAround(around: readonly Nesting[]): Why | undefined {
  const answers = new Set(around.map(({ outer, nested }) => listingOf(outer)?.ignored.get(nested)));
  if (answers.has(true)) return 'ignored';
  return answers.has(undefined) ? 'no-answer' : undefined;
}

function whyRefusedIn({ top, links, end, isFolder, around }: InRepository, { namedBy, projectRoot }: ShippingQuestion): Why | undefined {
  const outside = whyRefusedAround(around);
  if (outside !== undefined) return outside;
  const listing = listingOf(top);
  if (listing === null) return 'no-answer';
  const standing = standingOf(nameOnDisk(end, listing), isFolder, listing);
  const folder = gitFolderOf(projectRoot);
  const isOwn = !isFolder && isIn(end, folder) && [top, null].includes(repositoryOf(folder) ?? null);
  if (standing !== 'tracked' && !(standing === 'untracked' && isOwn)) return standing;
  // Whoever has the project has no ignored link, so a document cannot name one.
  return namedBy === 'document' && links.some((link) => standingOf(link, false, listing) === 'ignored') ? IGNORED_LINK : undefined;
}

/** Whether a path passes git's own folder, from the top of the repository it is in. */
function isGits(path: string, folder: string): boolean {
  return toForwardSlash(safePath.relative(repositoryOf(parentOf(path)) ?? folder, path)).split('/').some(namesGitFolder);
}

/** What is known before git is asked about the file: why it may not ship, or where to ask. Neither for one that ships. */
interface Place {
  readonly why?: Why;
  readonly ask?: InRepository;
}

function placeOf(links: readonly string[], end: string, isFolder: boolean, question: ShippingQuestion): Place {
  const { namedBy, gitTracker, projectRoot } = question;
  const folder = gitFolderOf(projectRoot);
  if ([...links, end].some((path) => isGits(path, folder))) return { why: 'git' };
  if (links.length === 0 && (namedBy !== 'document' || (isIn(end, folder) && gitTracker?.lists(end) === true))) return {};
  const top = repositoryOf(isFolder ? end : parentOf(end));
  const tops = links.map((link) => repositoryOf(parentOf(link)));
  if (top === undefined || tops.includes(undefined)) return { why: 'no-answer' };
  if (tops.some((other) => other !== top)) return { why: isIn(end, repositoryOf(folder) ?? folder) ? 'repository' : 'outside' };
  if (top !== null) {
    const around = repositoriesAround(top, folder);
    return around === undefined ? { why: 'no-answer' } : { ask: { top, links, end, isFolder, around } };
  }
  return [...links, end].every((path) => isIn(path, folder)) ? {} : { why: 'outside' };
}

/** The links on the way to `path`, but for those on the way to the project itself: the user opened it through them. */
function wayTo(path: string, root: string): LinksOnTheWay | undefined {
  if (isIn(path, root)) return linksOnTheWay(path, root);
  const way = linksOnTheWay(path, parse(path).root);
  const opened = linksOnTheWay(root, parse(root).root)?.links;
  return way && { ...way, links: way.links.filter((link) => opened?.includes(link) !== true) };
}

/** A path on its way to an answer. */
interface Placed {
  readonly from: string;
  readonly link: string | undefined;
  readonly end: string;
  readonly place: Place;
}

function placed(path: string, question: ShippingQuestion): Placed {
  const written = safePath.resolve(path);
  const refused = (why: Why, link?: string): Placed => ({ from: written, link, end: written, place: { why } });
  try {
    const way = wayTo(written, safePath.resolve(question.projectRoot));
    if (way === undefined) return { from: written, link: undefined, end: written, place: {} };
    const [link] = way.links;
    const end = way.isFolder ? gitFolderOf(way.end) : inRealFolder(way.end);
    return { from: link === undefined ? written : way.end, link, end, place: placeOf(way.links.map(inRealFolder), end, way.isFolder, question) };
  } catch (error) {
    if (isLinkChainRefusedError(error)) return refused('outside', written);
    // A defect is thrown on; what the system refused is the answer.
    linkResolutionFault(error);
    return refused('unreadable');
  }
}

function answerFor({ from, link, end, place }: Placed, question: ShippingQuestion): ShippingAnswer {
  const why = place.ask === undefined ? place.why : whyRefusedIn(place.ask, question);
  if (why === undefined) return { from };
  const askGitIn = why === 'untracked' ? place.ask?.top : parentOf(end);
  return {
    why,
    namedBy: question.namedBy,
    ...(link !== undefined && { link }),
    ...(link !== undefined && why !== 'outside' && { leadsTo: end }),
    ...((why === 'untracked' || why === 'no-answer') && askGitIn !== undefined && { askGitIn }),
  };
}

/**
 * {@link whetherShips} of many paths, in their order. Git lists each repository once, and is asked once about every file
 * that is in no list, however many paths there are.
 *
 * @param paths - Absolute, as written
 */
export function whetherEachShips(paths: readonly string[], question: ShippingQuestion): ShippingAnswer[] {
  const all = paths.map((path) => placed(path, question));
  askAbout(all.flatMap(({ place }) => place.ask ?? []), question.namedBy);
  return all.map((each) => answerFor(each, question));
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
const NARROW_PATTERN = 'Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.';

/** What to do about a file kept out for where it is: `end` is where a link leads in the project, undefined outside it. */
const MOVE_IT: Readonly<Record<ShippingNamer, (end: string | undefined) => string>> = {
  config: (end) => (end === undefined
    ? 'Have your build copy the file into the project, and name the copy instead of the link.'
    : `Name \`${end}\` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.`),
  pattern: () => NARROW_PATTERN,
  document: (end) => (end === undefined ? `${REMOVE_LINK} have your build copy it into the project and add the copy ${LINK_TO_DEST}` : `${REMOVE_LINK} add \`${end}\` ${LINK_TO_DEST}`),
  plugin: (end) => MOVE_IT.document(end),
  fixed: () => PUT_THE_FILE_THERE,
  source: () => POINT_SOURCE,
};

/** What to do about a file or folder of git's own. Never to remove it: it is some repository's history. */
const LEAVE_GIT_OUT: Readonly<Record<ShippingNamer, string>> = {
  config: 'Remove the entry that names it.',
  pattern: 'Narrow the pattern so it does not match it.',
  document: 'Remove the link to it.',
  plugin: "Leave it out with the plugin's `exclude:`.",
  fixed: PUT_THE_FILE_THERE,
  source: POINT_SOURCE,
};

function remedyOf({ why, namedBy, link }: ShippingRefusal, end: string | undefined, askGitIn: string | undefined): string {
  switch (why) {
    case 'git': return `Git's own files never ship. ${LEAVE_GIT_OUT[namedBy]}`;
    case 'no-answer': return `Make \`git status\` work in \`${askGitIn ?? '.'}\`.`;
    case 'unreadable': return 'Fix the permissions on the way to it.';
    case IGNORED_LINK: return `Link to \`${end ?? ''}\` itself.`;
    case 'untracked': return namedBy === 'source' ? POINT_SOURCE : `Add it to git in \`${askGitIn ?? '.'}\`.`;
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

/** The words for a refusal, for a caller that says for itself what comes of it. */
export function shippingRefusalWords(refusal: ShippingRefusal, locationRoot: string): ShippingRefusalWords {
  const { why, namedBy, link, leadsTo, askGitIn } = refusal;
  const shown = (path: string | undefined): string | undefined => path && shownIn(path, locationRoot);
  const end = shown(leadsTo);
  const isUncommitted = namedBy === 'source' && (why === 'ignored' || why === 'untracked');
  const called = isUncommitted ? 'a folder git tracks no file in' : REASONS[why];
  const leads = end === undefined ? called : `to ${end}, ${called}`;
  const reached = why === IGNORED_LINK ? 'reached by a symbolic link that git ignores, which nobody else has' : `reached by a symbolic link that leads ${leads}`;
  return { is: link === undefined ? called : reached, remedy: remedyOf(refusal, end, shown(askGitIn)) };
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
    if (isGitFolder(first.refusal)) return [{ path: key, text: `is git's own, ${NOT_SHIPPED} ${remedyOf(first.refusal, undefined, undefined)}` }];
    if (files.length <= FEW || first.refusal.link === undefined) return each;
    const through = shownIn(first.refusal.link, locationRoot);
    return each.slice(0, 1).map(({ path, text }) => ({ path, text: `${text} The same goes for ${String(files.length - 1)} more files through the link ${through}.` }));
  });
}
