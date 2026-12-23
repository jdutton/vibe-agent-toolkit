/**
 * The calls VAT makes on a model's files, each stating why it may leave the project: the files in VAT's
 * own cache are its state, and any other directory is one the operator named.
 */

import { modelCacheDirectory, outside, renameFileAtomicAs } from '@vibe-agent-toolkit/utils/io';

/** What is done with a model's files. */
interface ModelFileCalls {
  readonly read: (path: string) => Promise<Uint8Array>;
  readonly makeDirectory: (path: string) => Promise<unknown>;
  readonly write: (path: string, body: Uint8Array) => Promise<void>;
  /** Rename in one step. */
  readonly publish: (from: string, to: string) => Promise<void>;
  readonly remove: (path: string) => Promise<void>;
}

const VAT_OWN: ModelFileCalls = {
  read: (path) => outside.readFile('vatState', path),
  makeDirectory: (path) => outside.mkdir('vatState', path, { recursive: true }),
  write: (path, body) => outside.writeFile('vatState', path, body),
  publish: (from, to) => renameFileAtomicAs('vatState', from, to),
  remove: (path) => outside.unlink('vatState', path),
};

const OPERATOR_NAMED: ModelFileCalls = {
  read: (path) => outside.readFile('operatorPath', path),
  makeDirectory: (path) => outside.mkdir('operatorPath', path, { recursive: true }),
  write: (path, body) => outside.writeFile('operatorPath', path, body),
  publish: (from, to) => renameFileAtomicAs('operatorPath', from, to),
  remove: (path) => outside.unlink('operatorPath', path),
};

/**
 * The calls for the files beneath `directory`.
 *
 * @param directory - A model cache, or the directory of one model
 */
export function modelFileCalls(directory: string): ModelFileCalls {
  return directory === modelCacheDirectory() ? VAT_OWN : OPERATOR_NAMED;
}
