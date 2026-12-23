/**
 * How a settings file is read, by whose it is: the managed and user files are Claude's own state,
 * outside any project and read there on purpose; a project's files, and one the operator named, are
 * the run's ordinary input.
 */

import { lstat, openForReading, outside, readFile } from '@vibe-agent-toolkit/utils/io';

import type { SettingsLevel } from '../types.js';

/** The reads a settings lane makes of one file. */
export interface SettingsFileReads {
  /** The file's text. */
  text(path: string): Promise<string>;
  /** Fails when nothing is at `path` itself, link or not, or it cannot be looked at. */
  look(path: string): Promise<unknown>;
  /** Opens the file for reading and closes it: the only true test of whether it can be read. */
  tryOpen(path: string): Promise<void>;
}

/** The managed and user files. */
const CLAUDE_STATE_READS: SettingsFileReads = {
  text: async (path) => (await outside.readFile('claudeSettings', path)).toString('utf-8'),
  look: (path) => outside.lstat('claudeSettings', path),
  tryOpen: async (path) => (await outside.openForReading('claudeSettings', path)).close(),
};

/** A project's files, and a file the operator named. */
export const INPUT_READS: SettingsFileReads = {
  text: async (path) => (await readFile(path)).toString('utf-8'),
  look: (path) => lstat(path),
  tryOpen: async (path) => (await openForReading(path)).close(),
};

/** The reads for the file Claude loads at `level`. */
export function readsForLevel(level: SettingsLevel): SettingsFileReads {
  return level === 'managed' || level === 'user' ? CLAUDE_STATE_READS : INPUT_READS;
}
