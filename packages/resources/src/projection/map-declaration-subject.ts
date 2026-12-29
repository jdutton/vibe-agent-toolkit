/**
 * What the module of an adopter's map declares, as a function of one recording handle.
 *
 * Every file the module is made of is read through the handle, so the files a stored declaration is checked by are all it
 * was made from. This module reads no disk itself (the reduce zones hold it to that: dev-tools `io-boundary/zones.ts`,
 * and the `sole-recording-handle` lint rule on {@link declareMap}). The step (`map-declarations.ts`) makes the handle.
 */

import { createHash } from 'node:crypto';

import type { CallAnswers } from '@vibe-agent-toolkit/utils/recorded-calls';

import type { ModuleFiles } from '../modules/files.js';
import type { LoadedMap } from '../modules/load-map.js';

/** The one call the handle records: the digest of a file's text. */
export const MODULE_FILE = 'moduleFile';
type ModuleFileCall = typeof MODULE_FILE;

/** What a load of a module comes to: `Refused` when it cannot be used. */
export type ModuleLoad<Refused> = { readonly ok: true; readonly map: LoadedMap } | Refused;

interface MapDeclarationHandle<Refused extends { readonly ok: false }> {
  /** One file of the repository, recorded. */
  read(path: string): ReturnType<ModuleFiles['read']>;
  /** A capability, not a call: compiles the module and runs it once, over the files it is handed and no other. */
  load(files: ModuleFiles): Promise<ModuleLoad<Refused>>;
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** A digest of each file's text, or null for one that may not be read. */
export function moduleFileAnswers(files: ModuleFiles): CallAnswers<ModuleFileCall> {
  return {
    [MODULE_FILE]: (path) => {
      const read = files.read(path);
      return read.ok ? digestOf(read.text) : null;
    },
  };
}

/**
 * Loads a module.
 *
 * @returns What the load came to, and for one that can be used the document it is filed as
 */
export async function declareMap<Refused extends { readonly ok: false }>(handle: MapDeclarationHandle<Refused>): Promise<{ readonly loaded: ModuleLoad<Refused>; readonly document: string | undefined }> {
  const loaded = await handle.load({ read: (path) => handle.read(path) });
  if (!loaded.ok) return { loaded, document: undefined };
  const { kinds, tables, takes } = loaded.map;
  return { loaded, document: JSON.stringify({ input: { kinds: Object.keys(kinds) }, tables, parameters: takes }) };
}
