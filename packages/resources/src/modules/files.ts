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
  const isThroughLink = (path: string): boolean => {
    const absolute = safePath.join(root, path);
    if (linksAsFiles.has(absolute) || lstatSync(absolute).isSymbolicLink()) return true;
    const folder = safePath.join(path, '..');
    return folder !== '.' && isThroughLink(folder);
  };
  const problemOf = (path: string): string | undefined => {
    if (isAbsolutePath(path) || relativeEscapesRoot(path)) return 'It is outside the repository';
    if (isCredentialFile(path)) return 'It is a credential file';
    if (!isListed(path)) return 'There is no such file, or git ignores it';
    return isThroughLink(path) ? 'It is reached through a symbolic link' : undefined;
  };
  return {
    read: (path) => {
      try {
        const problem = problemOf(path);
        if (problem !== undefined) return { ok: false, problem };
        const absolute = safePath.join(root, path);
        return { ok: true, text: readTextContentSync(absolute).text, byteLength: lstatSync(absolute).size };
      } catch (error) {
        // The fault's own message names the host's path, so only its code is said.
        const fault = fsFaultOf(error);
        if (fault === undefined) throw error;
        return { ok: false, problem: `It could not be read: ${fault.errno}` };
      }
    },
  };
}
