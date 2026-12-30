/** What the helpers for an adopter's tests share: what they answer, and how they find in config what a test names. */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isVatError } from '@vibe-agent-toolkit/utils';

import { CONFIG_LOAD_CODE } from '../config-issues.js';
import { parseConfigFile } from '../config-parser.js';
import type { MapRow, MapRows } from '../modules/rows.js';
import type { MapConfig, ReduceConfig } from '../schemas/project-config.js';

import { absentModule } from './map-loading.js';

/** The declared columns only, in the order a run stores them. A boolean is 0 or 1. */
export type SqlRow = Readonly<Record<string, string | number | null>>;
export type SqlRows = Readonly<Record<string, readonly SqlRow[]>>;
/** What the modules gave `console`, a line each. */
export interface Printed { readonly printed: readonly string[] }
export type RunResult = Printed & (
  | { readonly outcome: 'rows'; readonly tables: SqlRows }
  | { readonly outcome: 'failed'; readonly code: string; readonly message: string });

/** The answer for what no run could use. */
export const unusable = (message: string, printed: readonly string[] = []): RunResult => ({ outcome: 'failed', code: 'CONFIG_INVALID', message, printed });

const asSqlRow = (row: MapRow): SqlRow => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === 'boolean' ? Number(value) : value]));

/** What a module gave, each row as a statement reads it. */
export const gave = (rows: MapRows, printed: readonly string[]): RunResult =>
  ({ outcome: 'rows', tables: Object.fromEntries(Object.entries(rows).map(([table, made]) => [table, made.map((row) => asSqlRow(row))])), printed });

/** Why it gave none, with what its own error said. */
export const failedWith = ({ code, message, thrown, printed }: { readonly code: string; readonly message: string; readonly thrown: string | null; readonly printed: readonly string[] }): RunResult =>
  ({ outcome: 'failed', code, message: thrown === null ? message : `${message}: ${thrown}`, printed });

interface Configs { readonly maps: MapConfig; readonly reduces: ReduceConfig }
type Block = keyof Configs;
type Named<B extends Block> = Readonly<Record<string, Configs[B]>>;
type Blocks = { readonly [B in Block]?: Named<B> | undefined };
type InConfig<B extends Block> =
  | { readonly ok: true; readonly configs: Named<B>; readonly configDir: string }
  | { readonly ok: false; readonly message: string };

/** `name` alone of a block of the config file, with the folder its module is relative to, or why a run would refuse it. */
export async function namedInConfig<B extends Block>(config: URL, block: B, name: string): Promise<InConfig<B>> {
  const configPath = fileURLToPath(config);
  let blocks: Blocks;
  try {
    blocks = (await parseConfigFile(configPath)).resources ?? {};
  } catch (error) {
    if (isVatError(error, CONFIG_LOAD_CODE)) return { ok: false, message: error.message };
    throw error;
  }
  const configs: Named<B> = blocks[block] ?? {};
  const found = Object.hasOwn(configs, name) ? configs[name] : undefined;
  if (found === undefined) return { ok: false, message: `resources.${block} has no \`${name}\` in ${configPath}.` };
  const configDir = dirname(configPath);
  const absent = absentModule({ [block]: { [name]: found } }, configDir);
  return absent === undefined ? { ok: true, configs: { [name]: found }, configDir } : { ok: false, message: absent };
}
