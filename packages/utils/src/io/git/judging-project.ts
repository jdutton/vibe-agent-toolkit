/** Which project says whether a path may ship: the one answer, for whoever asks the judge (`may-ship.ts`) of a path and has no project given. */

import { dirname } from 'node:path';

import { linkResolutionFault } from '../../errors/fs-fault.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { lstatSync } from '../fs/primitives.js';
import { findProjectRoot } from '../fs/project-utils.js';

/** Nothing there, or nothing the system will show, is no link: who reads it says so. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    // Throws what is no answer of the system's.
    linkResolutionFault(error);
    return false;
  }
}

/**
 * The project a path is judged in. A project found through a link would take what the link leads to for its own, so the
 * outermost link of the path that stands in a project decides: that project. A link that stands in none, such as `/tmp`,
 * only opens what is beneath it. With no such link, it is the project the path is in.
 *
 * @param path - A file or folder, as it is named: a link that only another link leads to is no part of it
 * @param projectOf - What a project is, for a caller that knows one where there is no config and no repository
 * @returns null where that is no project
 */
export function judgingProject(path: string, projectOf: (folder: string) => string | null = findProjectRoot): string | null {
  const named = safePath.resolve(path);
  const passed: string[] = [];
  for (let at = named, above = toForwardSlash(dirname(at)); at !== above; at = above, above = toForwardSlash(dirname(at))) passed.unshift(at);
  for (const at of passed) {
    const project = isLink(at) ? projectOf(dirname(at)) : null;
    if (project !== null) return project;
  }
  return projectOf(named);
}
