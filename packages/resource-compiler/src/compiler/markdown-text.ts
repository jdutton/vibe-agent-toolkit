/**
 * The one read of a markdown file the compiler makes, and the parse of what it read. What is compiled ships, so a command
 * or the transformer reads by {@link documentsThatShip}; the editor's support, which writes nothing, by {@link readMarkdownResource}.
 */

import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { gitFindRoot, judgingProject, shippingRefusalText, type ShippingQuestion, whetherEachShips } from '@vibe-agent-toolkit/utils/git';
import { findNodeWorkspaceRoot, openForReadingSync } from '@vibe-agent-toolkit/utils/io';

import { packageAround } from '../transformer/path-resolver.js';

import { toMarkdownResource } from './markdown-parser.js';
import type { MarkdownResource } from './types.js';

/**
 * The file's text. A byte-order mark is no part of it: before a `---` it would hide the frontmatter.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread: it could be waited on for ever
 */
function readMarkdownText(path: string): string {
  const reader = openForReadingSync(path);
  try {
    return new TextDecoder('utf-8').decode(reader.readAll());
  } finally {
    reader.close();
  }
}

/**
 * The file parsed, with the text it was parsed from.
 *
 * @throws as {@link readMarkdownText} does; and what the frontmatter's parser says, which quotes no file on the credentials list
 */
export function readMarkdownResource(path: string): { readonly resource: MarkdownResource; readonly source: string } {
  const source = readMarkdownText(path);
  try {
    return { resource: toMarkdownResource(source), source };
  } catch (error) {
    throw quotableParserError(error, path);
  }
}

/** A document to compile: where it is as named, and its text, parsed. */
export interface NamedDocument {
  readonly path: string;
  /** @throws for one that may not ship, saying why and what to do; and as {@link readMarkdownResource} does */
  readonly read: () => MarkdownResource;
}

/**
 * The project that judges what is compiled in `folder`. Where no repository says what is the project's, a workspace's
 * packages are all its own, so the folder that declares one is the project, and no other folder above the nearest config or
 * package is. In none of these it is `folder`.
 */
function compiledProject(folder: string): string {
  const judged = judgingProject(folder);
  if (judged !== null) return gitFindRoot(judged) === null ? (findNodeWorkspaceRoot(judged) ?? judged) : judged;
  return judgingProject(folder, (at) => findNodeWorkspaceRoot(at) ?? packageAround(at) ?? null) ?? folder;
}

/**
 * Each document at `paths`, to be read as the file its links lead to, where that may ship.
 *
 * @param folder - The input folder, or the importing file's: {@link compiledProject} says by which project it is judged
 * @param namedBy - A command's pattern, or an import, which names a file as a config does
 * @param subject - What a refusal says its words of
 */
export function documentsThatShip(paths: readonly string[], folder: string, namedBy: ShippingQuestion['namedBy'], subject: string): NamedDocument[] {
  const at = safePath.resolve(folder);
  const projectRoot = compiledProject(at);
  const answers = whetherEachShips(paths, { projectRoot, namedBy });
  return paths.map((path, nth) => ({
    path,
    read: () => {
      const answer = answers[nth];
      if (answer === undefined) throw new TypeError(`No answer for ${path}`);
      if ('why' in answer) throw new Error(`${subject} ${shippingRefusalText(answer, projectRoot)}`);
      return readMarkdownResource(answer.from).resource;
    },
  }));
}
