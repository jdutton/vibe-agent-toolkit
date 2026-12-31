/**
 * Whether a file's bytes may go into something shipped: the one answer for every command that copies a file, or predicts
 * a copy, so none judges a link and ships what it leads to.
 *
 * Two facts decide: which repository holds each link on the way, and which holds the file they lead to. A plain path the
 * config spells ships, ignored or not, unless it is git's own.
 */

import { dirname, parse } from 'node:path';

import { isFsFaultError, linkResolutionFault } from '../../errors/fs-fault.js';
import { isLinkChainRefusedError } from '../../errors/link-chain-refused.js';
import { namesGitFolder } from '../../name-fold.js';
import { issueLocation, safePath, toForwardSlash } from '../../path-core.js';
import { linksOnTheWay, type LinksOnTheWay } from '../fs/link-following.js';
import { isWithinUnder } from '../fs/tree-change/link-chain.js';

import { clearedWithGitRoots, gitFolderOf, gitPathIn, gitRepositoryOf } from './git-root.js';
import { runGit } from './git-run.js';
import type { GitTracker } from './git-tracker.js';
import { gitLsOthers, gitLsRecorded } from './git-utils.js';

/** Why a file may not ship: what its finding calls it, and what to do. */
const REASONS = {
  ignored: ['a file git ignores', 'If it is meant to ship, name the file itself under `files:`. Otherwise remove the link.'],
  outside: ['outside the project', 'Copy the file into the project, or remove the link.'],
  repository: ['in another repository', 'Copy the file into the project, or name the file itself under `files:`.'],
  untracked: ["not tracked by git, and not in the project's own folder", 'Commit it, or name the file itself under `files:`.'],
  git: ["one of git's own files", 'Those never ship.'],
  'no-answer': ['a file git gave no answer about', 'Make `git status` work in its folder.'],
  unreadable: ['a file the system would not show', 'Fix the permissions on the way to it.'],
} as const;

export interface ShippingRefusal {
  readonly why: keyof typeof REASONS;
  /** A link on the way is why, not the path itself. */
  readonly byLink: boolean;
  /** Where the links lead, absolute. Left out for a file outside the project: that is nobody's business. */
  readonly leadsTo?: string;
}

/** The file to read, with every link on the way followed; or why it may not ship. */
export type ShippingAnswer = { readonly from: string } | ShippingRefusal;

export interface ShippingQuestion {
  /** The folder of the config, or the one a command was given: an untracked file ships from inside it alone. */
  readonly projectRoot: string;
  /** What names the path: a document's text, or the config, by `spelled`: the path as written, or a pattern's fixed folder. */
  readonly namedBy: 'document' | { readonly spelled: string };
  /** A listing already made, which spares another. The answer is the same without it. */
  readonly gitTracker?: GitTracker | undefined;
}

/** What git lists of one repository, by absolute path: `files` says of each that is not ignored whether it is a tracked file. */
interface Listing {
  readonly files: ReadonlyMap<string, boolean>;
  /** Ignored files, and with a slash at the end the folders git ignores all of. */
  readonly ignored: ReadonlySet<string>;
}
const listings = new Map<string, Listing | null>();
clearedWithGitRoots(listings);

const isIn = (path: string, folder: string): boolean => isWithinUnder(path, folder, 'posix');
const parentOf = (path: string): string => toForwardSlash(dirname(path));
const passes = (path: string, from: string, isNamed: (part: string) => boolean): boolean => toForwardSlash(safePath.relative(from, path)).split('/').some(isNamed);
const isModules = (part: string): boolean => part === 'node_modules';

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
    const asked = { cwd: top, unreadable: { degrade: () => undefined } };
    const files = gitLsRecorded(asked);
    const ignored = files && gitLsOthers({ ...asked, ignored: true, directory: true });
    listing = files && ignored && { files: new Map(files.map(({ path, isRecordedFile }) => [safePath.join(top, path), isRecordedFile])), ignored: new Set(ignored.map((path) => `${top}/${path}`)) };
    listings.set(top, listing);
  }
  return listing;
}

/** The outermost folder on the way to `path` that git ignores all of. */
function ignoredFolderOf(path: string, top: string, { ignored }: Listing): string | undefined {
  let outermost: string | undefined;
  for (let at = path; at !== top; at = parentOf(at)) if (ignored.has(`${at}/`)) outermost = at;
  return outermost;
}

function standingOf(path: string, isFolder: boolean, top: string): 'tracked' | 'untracked' | 'ignored' | 'no-answer' {
  const listing = listingOf(top);
  if (listing === null) return 'no-answer';
  const { files, ignored } = listing;
  if (isFolder && [...files].some(([file, tracked]) => tracked && isIn(file, path))) return 'tracked';
  const tracked = isFolder ? undefined : files.get(path);
  if (tracked !== undefined) return tracked ? 'tracked' : 'untracked';
  if (ignored.has(path) || ignoredFolderOf(path, top, listing) !== undefined) return 'ignored';
  // In no listing: made since, or spelled in another letter case.
  const { status } = runGit(['check-ignore', '-q', '--', path], { cwd: top });
  if (status === 0) return 'ignored';
  return status === 1 ? 'untracked' : 'no-answer';
}

/** Whether the one link on the way is a package manager's: under `node_modules`, to another place there or a package git tracks. */
function isInstalled([link, further]: readonly string[], end: string, top: string | null, folder: string): boolean {
  const from = top ?? folder;
  if (link === undefined || further !== undefined || !passes(parentOf(link), from, isModules)) return false;
  if (passes(parentOf(end), from, isModules)) return true;
  const leadsTo = linksOnTheWay(link, parentOf(link))?.end;
  return top !== null && leadsTo !== undefined && leadsTo !== top && listingOf(top)?.files.get(`${leadsTo}/package.json`) === true;
}

/** Whether the config spelled an ignored folder that holds the links and the file alike: the file beside a link ships, so it does. */
function isSpelledOutput(links: readonly string[], end: string, top: string, spelled: string): boolean {
  const listing = listingOf(top);
  const folder = listing === null ? undefined : ignoredFolderOf(end, top, listing);
  return folder !== undefined && [gitPathIn(spelled, top), ...links].every((path) => isIn(path, folder));
}

/** A reason, or that a link on the way is what git ignores: the path as written is ignored, whatever it leads to. */
type Why = ShippingRefusal['why'] | 'ignored-link';

function whyRefusedWithoutGit({ links, end }: LinksOnTheWay, { namedBy }: ShippingQuestion, folder: string): ShippingRefusal['why'] | undefined {
  if ([...links, end].every((path) => isIn(path, folder))) return undefined;
  return namedBy !== 'document' && isInstalled(links, end, null, folder) ? undefined : 'outside';
}

/** Why a file may not ship when the links on the way and what they lead to are all in the repository at `top`. */
function whyRefusedIn(top: string, { links, end, isFolder }: LinksOnTheWay, { namedBy }: ShippingQuestion, folder: string): Why | undefined {
  // Whoever has the project has no ignored link, so a document cannot name one.
  if (namedBy === 'document' && links.some((link) => standingOf(link, false, top) === 'ignored')) return 'ignored-link';
  const standing = standingOf(end, isFolder, top);
  if (standing === 'tracked') return undefined;
  if (standing === 'untracked') return isIn(end, folder) && [top, null].includes(repositoryOf(folder) ?? null) ? undefined : standing;
  if (standing === 'no-answer' || namedBy === 'document') return standing;
  return isInstalled(links, end, top, folder) || isSpelledOutput(links, end, top, namedBy.spelled) ? undefined : standing;
}

function whyRefused(way: LinksOnTheWay, question: ShippingQuestion): Why | undefined {
  const { links, end, isFolder } = way;
  const { namedBy, gitTracker } = question;
  const folder = gitFolderOf(question.projectRoot);
  if ([...links, end].some((path) => passes(path, repositoryOf(parentOf(path)) ?? folder, namesGitFolder))) return 'git';
  if (links.length === 0 && (namedBy !== 'document' || (isIn(end, folder) && gitTracker?.lists(end) === true))) return undefined;
  const top = repositoryOf(isFolder ? end : parentOf(end));
  const tops = links.map((link) => repositoryOf(parentOf(link)));
  if (top === undefined || tops.includes(undefined)) return 'no-answer';
  if (tops.some((other) => other !== top)) return isIn(end, tops[0] ?? folder) ? 'repository' : 'outside';
  return top === null ? whyRefusedWithoutGit(way, question, folder) : whyRefusedIn(top, way, question, folder);
}

/** The links on the way to `path`, but for those on the way to the project itself: the user opened it through them. */
function wayTo(path: string, root: string): LinksOnTheWay | undefined {
  if (isIn(path, root)) return linksOnTheWay(path, root);
  const way = linksOnTheWay(path, parse(path).root);
  const opened = linksOnTheWay(root, parse(root).root)?.links;
  return way && { ...way, links: way.links.filter((link) => opened?.includes(link) !== true) };
}

/**
 * The file whose bytes may go into something shipped under the name `path`, or why none may. A path that leads to nothing
 * is given back: its caller says it is missing.
 *
 * @param path - Absolute, as written
 */
export function whetherShips(path: string, question: ShippingQuestion): ShippingAnswer {
  const written = safePath.resolve(path);
  try {
    const way = wayTo(written, safePath.resolve(question.projectRoot));
    if (way === undefined) return { from: written };
    const why = whyRefused(way, question);
    if (why === 'ignored-link') return { why: 'ignored', byLink: false };
    const byLink = way.links.length > 0;
    if (why === undefined) return { from: byLink ? way.end : written };
    return { why, byLink, ...(byLink && why !== 'outside' && { leadsTo: way.end }) };
  } catch (error) {
    if (isLinkChainRefusedError(error)) return { why: 'outside', byLink: true };
    // A defect is thrown on; what the system refused is the answer.
    linkResolutionFault(error);
    return { why: 'unreadable', byLink: false };
  }
}

/** What a refusal says of the path it is about, which its caller names first: where a link leads, why that may not ship, and what to do. */
export function shippingRefusalText({ why, byLink, leadsTo }: ShippingRefusal, locationRoot: string): string {
  const [called, advice] = REASONS[why];
  const target = leadsTo === undefined ? called : `to ${issueLocation(leadsTo, locationRoot)}, which is ${called}`;
  const reached = byLink ? `reached by a symbolic link that leads ${target}` : called;
  return `is ${reached}, so it does not ship. ${advice}`;
}
