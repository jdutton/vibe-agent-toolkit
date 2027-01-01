/**
 * Copying one of the author's files into a skill bundle, classified once.
 *
 * A copy touches two trees and its errno does not say which one refused, so the
 * two sides are separate steps: the source is proven readable first (the `source`
 * side, origin `content`), and only then is the bundle written (the `destination`
 * side) — its reads still classified on the source's side by `copyRegularFile`. The
 * bundle's LAYOUT is decided by the skill's own `files:` config, so the write is
 * classified with `shapeFromSource`: a dest that lands on or under another dest's
 * file is the skill's to fix, while a full disk stays the destination's.
 *
 * The fault keeps `subject` in its `action`, so the message names what the author
 * can locate — a `files:` entry, a linked file — and not only the absolute path
 * the OS named.
 */

import { dirname } from 'node:path';

import { safePath, withFsFault } from '@vibe-agent-toolkit/utils';
import { shippingRefusalText, type ShippingQuestion, whetherShips } from '@vibe-agent-toolkit/utils/git';
import { copyRegularFile, mkdir, openForReading, writeFile } from '@vibe-agent-toolkit/utils/io';

import { packagingInputError } from './packaging-errors.js';

/** One of the author's files, as named: `path` is absolute. */
export interface NamedFile extends ShippingQuestion {
  readonly path: string;
}

/**
 * The file to read for one the author named, with every link on the way followed.
 *
 * @throws a packaging input error, saying what to do, for a file that may not ship
 */
export function fileThatShips(subject: string, { path, ...question }: NamedFile): string {
  const answer = whetherShips(path, question);
  if ('from' in answer) return answer.from;
  throw packagingInputError(`${subject} ${shippingRefusalText(answer, question.projectRoot)}`);
}

/**
 * Prove `path` readable by opening it for reading and closing it.
 *
 * Never `access(R_OK)`: Node documents that on Windows it ignores ACLs, so an
 * ACL-denied source passed it and then failed inside the copy, under the guard of
 * the wrong side.
 *
 * @param path A file the build is about to read
 */
async function proveReadable(path: string): Promise<void> {
  // Never blocks: a named pipe is refused (`EFTYPE`), not waited on for a writer.
  const reader = await openForReading(path);
  await reader.close();
}

/**
 * Copy one file into the bundle, creating the directory it lands in — only once the
 * source is proven readable, so a refused source never leaves a directory behind.
 *
 * The copy is made the one way a file is made in a tree VAT is building (`copyRegularFile`):
 * each directory on the way is a real one or is made, the file is created exclusively, and a
 * regular file already at the name is replaced. A file where one of its directories goes is the
 * skill's own layout — a `source` fault naming it — like every other shape the config decides.
 *
 * @param subject What the author can locate: `files: entry 'x'`, `linked file docs/a.md`
 * @param named The author's file, judged here
 * @param bundleRoot The bundle's root directory, which the packager made
 * @param targetPath Where it lands, under `bundleRoot`
 */
export async function copyIntoBundle(subject: string, named: NamedFile, bundleRoot: string, targetPath: string): Promise<void> {
  const sourcePath = fileThatShips(subject, named);
  await withFsFault({ side: 'source', origin: 'content', action: `read ${subject}` }, () => proveReadable(sourcePath));
  await withFsFault({ side: 'destination', shapeFromSource: true, action: `copy ${subject} into the bundle` }, () =>
    copyRegularFile(sourcePath, bundleRoot, safePath.relative(bundleRoot, targetPath), { side: 'source', reading: subject, existing: 'replace', writing: `${subject} into the bundle` }));
}

/**
 * Write text this run composed: a document with its links rewritten, or a manifest.
 *
 * @param action What a refusal says was being done
 * @param targetPath Where it lands, in the package
 * @param text What {@link fileThatShips} let the run read, rewritten, or text no file was read for
 */
export function writeComposed(action: string, targetPath: string, text: string): Promise<void> {
  // The package's layout is the skill's own, so a file where a directory goes is the skill's; a full disk is not.
  return withFsFault({ side: 'destination', shapeFromSource: true, action }, async () => {
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, text);
  });
}
