import { createHash } from 'node:crypto';

import { appendAll, compareCodeUnits, forEachInOrder, safePath, toForwardSlash, withFsFault } from '@vibe-agent-toolkit/utils';
import { DirectoryWalkRevisitedError, direntKindFollowing, followedRealpath, readdir, readFile } from '@vibe-agent-toolkit/utils/io';

/** A refusal while hashing is a fault of the skill source's content, naming the path read. */
const SKILL_SOURCE = { side: 'source', origin: 'content' } as const;

/**
 * Deterministic SHA-256 content hash of a directory tree.
 *
 * Walks the tree, sorts entries by forward-slash relative path, and feeds each
 * relative path plus its bytes into a single hash. Order-independent and
 * platform-independent (forward-slash keys). Symlinks are followed only via
 * the directory listing; staging, which refuses symlinks, hashes its own copy.
 *
 * @param dir Absolute path to the directory to hash.
 * @returns 64-char lowercase hex SHA-256.
 * @throws {DirectoryWalkRevisitedError} When a link leads back to a directory it is in.
 * @throws {FsFaultError} A `source` fault, when the OS will not read a file or list a directory in it.
 */
export async function hashDirectory(dir: string): Promise<string> {
  const files = await collectFiles(dir, dir, new Map(), new Map());
  files.sort((a, b) => {
    if (a.rel < b.rel) return -1;
    if (a.rel > b.rel) return 1;
    return 0;
  });

  const hash = createHash('sha256');
  // In order: `hash.update` order is the digest, and one file's bytes are held at a time.
  await forEachInOrder(files, async (item) => {
    hash.update(item.rel, 'utf-8');
    hash.update('\0');
    if ('sameAs' in item) hash.update(item.sameAs, 'utf-8');
    else hash.update(await withFsFault({ ...SKILL_SOURCE, action: `read the skill source at ${item.abs}`, path: item.abs }, () => readFile(item.abs)));
    hash.update('\0');
  });
  return hash.digest('hex');
}

/**
 * What the hash covers: a file; or a further name for a directory already covered, `rel` ending in the
 * `/` no file's does, with the name it was covered under.
 */
type Hashed = { readonly rel: string; readonly abs: string } | { readonly rel: string; readonly sameAs: string };

/**
 * What the hash covers under `current`. A directory is read under the first of its names, in order of
 * name; under each further one it is only recorded, so links that double at every level cost no more
 * than there are links.
 *
 * @param within - The directories `current` is in, by real path. Only a link back to one of those is
 *   a loop. `FollowedWalk` refuses a second link to any directory, for a copy must choose one name;
 *   a hash covers both.
 * @param covered - Every directory read so far, by real path, with the name it was read under
 */
async function collectFiles(
  root: string,
  current: string,
  within: ReadonlyMap<string, string>,
  covered: Map<string, string>,
): Promise<Hashed[]> {
  // `root` is the tree hashed: every link beneath it is read by its text before the kernel follows it.
  const real = toForwardSlash(await withFsFault({ ...SKILL_SOURCE, action: `resolve ${current}`, path: current }, () => followedRealpath(current, root)));
  const enteredAs = within.get(real);
  if (enteredAs !== undefined) throw new DirectoryWalkRevisitedError(current, enteredAs);
  const rel = toForwardSlash(safePath.relative(root, current));
  const sameAs = covered.get(real);
  if (sameAs !== undefined) return [{ rel: `${rel}/`, sameAs }];
  covered.set(real, rel);
  const chain = new Map(within).set(real, current);
  const entries = await withFsFault(
    { ...SKILL_SOURCE, action: `list the skill source at ${current}`, path: current },
    () => readdir(current, { withFileTypes: true }),
  );
  const out: Hashed[] = [];
  // Which name a directory is read under is in the digest, and a listing comes in any order.
  await forEachInOrder(entries.toSorted((a, b) => compareCodeUnits(a.name, b.name)), async (entry) => {
    const abs = safePath.join(current, entry.name);
    // The hash covers what ships, so a link is followed to its bytes. A
    // dangling link or a special file has no bytes to hash and contributes
    // nothing — decided here, by name, rather than by falling off the end.
    // A link back to a directory it is in is refused rather than
    // followed until the stack gives out.
    const kind = await withFsFault({ ...SKILL_SOURCE, action: `examine the skill source at ${abs}`, path: abs }, () => direntKindFollowing(current, entry, root));
    switch (kind) {
      case 'directory':
        appendAll(out, await collectFiles(root, abs, chain, covered));
        break;
      case 'file':
        out.push({ rel: toForwardSlash(safePath.relative(root, abs)), abs });
        break;
      case 'dangling':
      case 'other':
        break;
    }
  });
  return out;
}
