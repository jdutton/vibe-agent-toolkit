/**
 * The reads this package makes of Claude's files, each by whose they are. The caller says, always: the
 * same `settings.json` or plugin directory is Claude's own state, or a path the operator gave.
 */

import type { Dirent } from 'node:fs';
import { basename, dirname } from 'node:path';

import { type CountedReader, entryPresentIn, type IoPurpose, outside } from '@vibe-agent-toolkit/utils/io';

/** `claudeSettings`: Claude's own state, managed or under `~/.claude`. `operatorPath`: a project's, or one the operator named. */
export type InputPurpose = Extract<IoPurpose, 'claudeSettings' | 'operatorPath'>;

/** The text of a file the operator named. A pipe is read to its end, and can be read only once. */
export async function readNamedText(path: string): Promise<string> {
  return (await outside.readFileForText('operatorPath', path)).toString('utf-8');
}

/**
 * The text of a file met in a plugin's tree.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread: it could be waited on for ever
 */
export function readTreeText(purpose: InputPurpose, path: string): Promise<string> {
  return textOf(openInput(purpose, path));
}

/** All the text of a file opened by `openForReading`, which refuses what is no file; it is closed after. */
export async function textOf(opened: Promise<CountedReader>): Promise<string> {
  const reader = await opened;
  try {
    return (await reader.readAll()).toString('utf-8');
  } finally {
    await reader.close();
  }
}

/** What `work` on the file at `path` answers. What it throws names the file in its `path`, which a parser's error does not. */
export async function naming<T>(path: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && !('path' in error)) Object.assign(error, { path });
    throw error;
  }
}

/** The directory's entries, no link followed. */
export function listInput(purpose: InputPurpose, path: string): Promise<Dirent<string>[]> {
  return purpose === 'claudeSettings'
    ? outside.readdir('claudeSettings', path, { withFileTypes: true })
    : outside.readdir('operatorPath', path, { withFileTypes: true });
}

/** Opens the file and reads a byte: the only true test of whether it can be read. A directory opens, and refuses the read. */
export async function tryReadInput(purpose: InputPurpose, path: string): Promise<void> {
  const reader = await openInput(purpose, path);
  try {
    await reader.read(Buffer.alloc(1), 0);
  } finally {
    await reader.close();
  }
}

function openInput(purpose: InputPurpose, path: string): Promise<CountedReader> {
  return purpose === 'claudeSettings' ? outside.openForReading('claudeSettings', path) : outside.openForReading('operatorPath', path);
}

/**
 * Whether anything is at `path`, its links followed.
 *
 * @throws FsFaultError when the system refuses to say, of `path` or of what it leads to
 */
export function inputPresent(purpose: InputPurpose, path: string): boolean {
  const [directory, name] = [dirname(path), basename(path)];
  return purpose === 'claudeSettings' ? entryPresentIn(directory, name, 'claudeSettings') : entryPresentIn(directory, name, 'operatorPath');
}
