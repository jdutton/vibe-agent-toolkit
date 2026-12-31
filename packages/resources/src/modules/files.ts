/** Which files a module may be read from: git content of this repository, through no link, and no credential file. */

import { fsFaultOf, isAbsolutePath, relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { lstatSync, readTextContentSync } from '@vibe-agent-toolkit/utils/io';


/** One file of the repository, or why it is refused. The reason names no path and quotes nothing of the file. */
export type ModuleFileRead =
  | { readonly ok: true; readonly text: string; readonly byteLength: number }
  | { readonly ok: false; readonly problem: string };

export interface ModuleFiles {
  /** @param path - Relative to the repository, with `/` */
  read(path: string): ModuleFileRead;
}

const NO_SUCH_FILE = 'There is no such file, or git ignores it';

/** What the run knows of the repository, all of it needed to say that a file is git content. */
interface RepositoryFiles {
  /** The repository's own root, absolute. */
  readonly root: string;
  /** Whether git tracks a path, or would add it: relative to {@link root}, with `/`. */
  readonly isListed: (path: string) => boolean;
  /** Links that a checkout without links wrote as plain files, as `gitLinksCheckedOutAsFiles` gives them. */
  readonly linksAsFiles: ReadonlySet<string>;
  /** Whether a file, by its path under {@link root}, is one that holds credentials. Asked before anything is read. */
  readonly isCredentialFile: (path: string) => boolean;
}

/** Reads modules from a repository's git content. A refusal names no path and quotes nothing, so no link's target shows. */
export function repositoryFiles({ root, isListed, linksAsFiles, isCredentialFile }: RepositoryFiles): ModuleFiles {
  const isLink = (path: string): boolean => lstatSync(safePath.join(root, path)).isSymbolicLink();
  const isUnderLink = (path: string): boolean => {
    const folder = safePath.join(path, '..');
    return folder !== '.' && (isLink(folder) || isUnderLink(folder));
  };
  const problemOf = (path: string): string | undefined => {
    if (isAbsolutePath(path) || relativeEscapesRoot(path)) return 'It is outside the repository';
    return isListed(path) ? undefined : NO_SUCH_FILE;
  };
  /** Git lists what its index names, so this finds what a snapshot would not hold: a file whose folder is a link since, or that is a folder. */
  const problemOnDisk = (path: string): string | undefined => {
    const absolute = safePath.join(root, path);
    const found = lstatSync(absolute);
    if (isUnderLink(path) || (!found.isFile() && !found.isSymbolicLink())) return NO_SUCH_FILE;
    // Before the list is asked: that follows a link, and its answer would say what the link leads to.
    if (found.isSymbolicLink() || linksAsFiles.has(absolute)) return 'It is reached through a symbolic link';
    return isCredentialFile(path) ? 'It is a credential file' : undefined;
  };
  return {
    read: (path) => {
      // Outside the `try`: that git gives no answer is no fault of this file.
      const unlisted = problemOf(path);
      if (unlisted !== undefined) return { ok: false, problem: unlisted };
      try {
        const problem = problemOnDisk(path);
        if (problem !== undefined) return { ok: false, problem };
        const absolute = safePath.join(root, path);
        return { ok: true, text: readTextContentSync(absolute).text, byteLength: lstatSync(absolute).size };
      } catch (error) {
        // The fault's own message names the host's path, so only its code is said.
        const fault = fsFaultOf(error);
        if (fault === undefined) throw error;
        // It lists one that was deleted too.
        if (fault.faultClass === 'absent') return { ok: false, problem: NO_SUCH_FILE };
        return { ok: false, problem: `It could not be read: ${fault.errno}` };
      }
    },
  };
}
