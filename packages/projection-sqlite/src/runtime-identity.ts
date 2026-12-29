/**
 * The runtime a map ran on, as the `runtimeDigest` of its row sets' identity names it: another Node,
 * V8, Unicode, ICU or SQLite, or another machine kind, can answer differently for the same bytes and
 * code. Read here because SQLite is one of the parts. VAT's own instances name none.
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { openMemoryDatabase } from '@vibe-agent-toolkit/utils/sqlite';

/** Every part of the runtime a map's rows depend on. */
export interface RuntimeParts {
  readonly node: string;
  readonly v8: string;
  /** Empty when Node is built without `Intl`, as `icu` is. */
  readonly unicode: string;
  readonly icu: string;
  readonly platform: string;
  readonly arch: string;
  readonly sqlite: string;
}

/**
 * The parts of the runtime this process is.
 *
 * @param database - Any open connection, asked for its SQLite's version
 * @returns The parts
 */
export function runtimeParts(database: DatabaseSync): RuntimeParts {
  const { node, v8, unicode = '', icu = '' } = process.versions;
  const sqlite = database.prepare('SELECT sqlite_version() AS version').get()?.['version'];
  return { node, v8, unicode, icu, platform: process.platform, arch: process.arch, sqlite: String(sqlite) };
}

/**
 * The digest a row set's identity carries for a runtime. Each part is hashed beside its name, in the
 * names' order, so a value moved to another part is another runtime.
 *
 * @param parts - The runtime
 * @returns Its digest
 */
export function runtimeDigestOf(parts: RuntimeParts): string {
  const named = Object.entries(parts).sort(([a], [b]) => compareCodeUnits(a, b));
  return createHash('sha256').update(JSON.stringify(named)).digest('hex');
}

let own: string | undefined;

/** The digest of the runtime this process is, which cannot change while it runs. */
export function thisRuntimeDigest(): string {
  if (own !== undefined) return own;
  const database = openMemoryDatabase();
  try {
    own = runtimeDigestOf(runtimeParts(database));
  } finally {
    database.close();
  }
  return own;
}
