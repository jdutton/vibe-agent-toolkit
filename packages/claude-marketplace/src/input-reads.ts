/**
 * The reads this package makes of Claude's files, each by whose they are. The caller says, always: the
 * same `settings.json` or plugin directory is Claude's own state, or a path the operator gave.
 */

import type { Dirent } from 'node:fs';
import { basename, dirname } from 'node:path';

import { entryPresentIn, type IoPurpose, outside } from '@vibe-agent-toolkit/utils/io';

/** `claudeSettings`: Claude's own state, managed or under `~/.claude`. `operatorPath`: a project's, or one the operator named. */
export type InputPurpose = Extract<IoPurpose, 'claudeSettings' | 'operatorPath'>;

/** The file's text. */
export async function readInputText(purpose: InputPurpose, path: string): Promise<string> {
  const bytes = purpose === 'claudeSettings' ? outside.readFile('claudeSettings', path) : outside.readFile('operatorPath', path);
  return (await bytes).toString('utf-8');
}

/** The directory's entries, no link followed. */
export function listInput(purpose: InputPurpose, path: string): Promise<Dirent<string>[]> {
  return purpose === 'claudeSettings'
    ? outside.readdir('claudeSettings', path, { withFileTypes: true })
    : outside.readdir('operatorPath', path, { withFileTypes: true });
}

/** Opens the file for reading and closes it: the only true test of whether it can be read. */
export async function tryOpenInput(purpose: InputPurpose, path: string): Promise<void> {
  const open = purpose === 'claudeSettings' ? outside.openForReading('claudeSettings', path) : outside.openForReading('operatorPath', path);
  await (await open).close();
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
