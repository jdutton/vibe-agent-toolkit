/**
 * The root's tree answers: what a recorded host asks of the tree under a root, answered from the
 * root's git-content listing, its workspace links and its case rule alone. TypeScript-free, and free
 * of any real path: every question and every answer is root-relative with forward slashes (`''` is
 * the root), so one listing at two roots of different depth and name answers alike.
 *
 * ## What it answers
 *
 * A file exists when it is listed; a directory exists when a listed file lies beneath it, or it is a
 * link's directory; a directory's entries are its listed files and the directories holding them, with
 * the links' directories beneath it. It never reads disk, so nothing gitignored exists, and the only
 * `node_modules` paths are the links an isolated install of the root's workspace presents
 * (`workspace-links.ts`): a path through a link is answered as the member's own path (`contentPath`,
 * `fileExists`, `directoryExists`, `entries`), and `realpath` maps through the link. Anything else is
 * the identity (a tracked symlink is one listed name). Git content under a `node_modules` is in no
 * tree. Under a folding case rule, a question in another case answers the listed spelling.
 *
 * `entries` answers a digest of the names, not the names: a recorded call holds the digest, and
 * {@link RootTree.entriesOf} gives the names behind it to the host that must return them.
 *
 * Questions about a path outside the root never reach it. The handle translates a synthetic question
 * with `SyntheticPaths.inside` and answers an outside one absent itself.
 */

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';
import { callsDigest, type CallAnswers } from '@vibe-agent-toolkit/utils/recorded-calls';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import { inNodeModules, linkDirectoriesUnder, linkedPath, withCaseRule, type WorkspaceLinkTable } from './workspace-links.js';

/** What a tree answers from. Structured-clone safe; holds no real path, so the worker never sees the root. */
export interface RootFacts {
  /** Git content, root-relative. */
  readonly listing: readonly string[];
  readonly links: WorkspaceLinkTable;
  readonly foldsCase: boolean;
}

export type TreeCall = 'contentPath' | 'fileExists' | 'directoryExists' | 'entries' | 'realpath' | 'caseRule';

export interface RootTree {
  readonly facts: RootFacts;
  readonly answers: CallAnswers<TreeCall>;
  /** The names behind an `entries` digest. */
  entriesOf(directory: string): { readonly files: readonly string[]; readonly directories: readonly string[] };
}

const NODE_MODULES = 'node_modules';

interface DirectoryNames {
  readonly files: Set<string>;
  readonly directories: Set<string>;
}

/** @returns Whether a root-relative directory is one a link can sit directly beneath: a `node_modules`, or an `@scope` directory in one */
function holdsLinks(relative: string): boolean {
  const slash = relative.lastIndexOf('/');
  const last = relative.slice(slash + 1);
  if (last === NODE_MODULES) return true;
  const parent = slash < 0 ? '' : relative.slice(0, slash);
  return last.startsWith('@') && (parent === NODE_MODULES || parent.endsWith(`/${NODE_MODULES}`));
}

/** @returns A link target as a root-relative path: the root's own `.` is `''` */
function targetPath(path: string): string {
  return path === '.' ? '' : path;
}

/** @returns The directory holding a root-relative path, `''` for the root */
function parentDirectory(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * The tree over a root's facts.
 *
 * @param facts - The listing, links and case rule
 * @returns The tree
 */
export function rootTreeOf(facts: RootFacts): RootTree {
  const fold = (path: string): string => (facts.foldsCase ? path.toLowerCase() : path);
  const links = withCaseRule(facts.links, facts.foldsCase);
  const files = new Map<string, string>();
  const directories = new Map<string, DirectoryNames>();
  const linkParents = new Set(Object.values(links.links).map((link) => fold(parentDirectory(link.nodeModules))));

  const directoryAt = (directory: string): DirectoryNames => {
    const key = fold(directory);
    let names = directories.get(key);
    if (names === undefined) {
      names = { files: new Set(), directories: new Set() };
      directories.set(key, names);
    }
    return names;
  };
  // Git content under a `node_modules` is no file here, as in the resolution host: only links are.
  for (const path of facts.listing.filter((each) => !inNodeModules(each))) {
    files.set(fold(path), path);
    const segments = toForwardSlashAnyPlatform(path).split('/');
    let directory = '';
    for (const [index, name] of segments.entries()) {
      const names = directoryAt(directory);
      if (index === segments.length - 1) {
        names.files.add(name);
        break;
      }
      names.directories.add(name);
      directory = directory === '' ? name : `${directory}/${name}`;
    }
  }

  /** `path`, through a link to the member's path (TypeScript's `realpath`); itself when not through a link. */
  const real = (path: string): string => {
    // Only a path naming `node_modules` can be through a link.
    if (!path.includes(NODE_MODULES)) return path;
    const linked = linkedPath(links, path);
    return linked === undefined ? path : targetPath(linked);
  };
  const linkDirectories = (directory: string): string[] => (holdsLinks(directory) ? linkDirectoriesUnder(links, directory) : []);
  const names = (directory: string): { readonly files: readonly string[]; readonly directories: readonly string[] } => {
    const target = real(directory);
    const key = fold(target);
    const held = directories.get(key);
    const subdirectories = new Set(held?.directories);
    if (linkParents.has(key)) subdirectories.add(NODE_MODULES);
    for (const name of linkDirectories(target)) subdirectories.add(name);
    return { files: [...held?.files ?? []].sort(compareCodeUnits), directories: [...subdirectories].sort(compareCodeUnits) };
  };
  const contentPath = (question: string): string | null => files.get(fold(real(question))) ?? null;

  return {
    facts,
    entriesOf: names,
    answers: {
      contentPath,
      fileExists: (question) => contentPath(question) !== null,
      directoryExists: (question) => {
        const target = real(question);
        return directories.has(fold(target)) || linkDirectories(target).length > 0;
      },
      entries: (question) => callsDigest(JSON.stringify(names(question))),
      realpath: real,
      caseRule: () => facts.foldsCase,
    },
  };
}
