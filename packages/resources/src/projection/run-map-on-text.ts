/** `runMapOnText`: one of an adopter's maps on one text, set up as config sets it up, for a test of the adopter's. */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';
import { isVatError } from '@vibe-agent-toolkit/utils';

import { CONFIG_LOAD_CODE } from '../config-issues.js';
import { parseConfigFile } from '../config-parser.js';
import { type LoadedMap, reads } from '../modules/load-map.js';
import { mapFile, type MapOutcome } from '../modules/map-file.js';
import { type ParseDispatcher, withParseDispatcher } from '../parse-dispatcher.js';
import type { MapConfig } from '../schemas/project-config.js';

import { BLOB_NOT_TEXT } from './blob-condition-codes.js';
import { runRootOf } from './identity.js';
import { absentMapModule, loadMaps } from './map-loading.js';
import { asSqlRow } from './map-relations.js';

/** The declared columns only, in the order a run stores them. A boolean is 0 or 1. */
export type SqlRow = Readonly<Record<string, string | number | null>>;
export type SqlRows = Readonly<Record<string, readonly SqlRow[]>>;
/** What the modules gave `console`, a line each. */
export interface Printed { readonly printed: readonly string[] }
export type RunResult = Printed & (
  | { readonly outcome: 'rows'; readonly tables: SqlRows }
  | { readonly outcome: 'failed'; readonly code: string; readonly message: string });

interface MapOnText {
  readonly config: URL;
  readonly map: string;
  readonly kind: MapKind;
  readonly text: string;
}

const unusable = (message: string, printed: readonly string[] = []): RunResult => ({ outcome: 'failed', code: 'CONFIG_INVALID', message, printed });

/** The maps `configPath` names, or why a run would refuse its config. */
async function configuredMaps(configPath: string): Promise<Readonly<Record<string, MapConfig>> | string> {
  try {
    return (await parseConfigFile(configPath)).resources?.maps ?? {};
  } catch (error) {
    if (isVatError(error, CONFIG_LOAD_CODE)) return error.message;
    throw error;
  }
}

async function mapText(map: LoadedMap, { kind, text }: MapOnText, name: string, dispatcher: ParseDispatcher): Promise<RunResult> {
  if (!reads(map, kind)) return unusable(`The map \`${name}\` takes no file as \`${kind}\`: it reads ${Object.keys(map.kinds).join(', ')}.`);
  // A run removes a file's byte-order mark as it decodes it.
  const decoded = text.replace(/^\uFEFF/u, '');
  const mapAs = async <Kind extends MapKind>(as: LoadedMap<Kind>, kindGiven: Kind): Promise<MapOutcome | undefined> =>
    (await mapFile(dispatcher.moduleJob, [as], { kind: kindGiven, text: decoded, byteLength: Buffer.byteLength(text) }, { keepPrinted: true }))[0];
  const given = await mapAs(map, kind);
  const outcome = given?.state === 'defective' && given.code === BLOB_NOT_TEXT && reads(map, 'raw') ? await mapAs(map, 'raw') : given;
  if (outcome === undefined) throw new Error(`The map ${name} gave no outcome.`);
  const { printed } = outcome;
  if (outcome.state === 'facts') return { outcome: 'rows', tables: Object.fromEntries(Object.entries(outcome.rows).map(([table, rows]) => [table, rows.map(asSqlRow)])), printed };
  return { outcome: 'failed', code: outcome.code, message: outcome.thrown === null ? outcome.message : `${outcome.message}: ${outcome.thrown}`, printed };
}

/**
 * Runs one map on `text`, with the module and the parameters that `config`, the adopter's config file, gives it. It
 * routes nothing and stores nothing, and having no path it withholds nothing: test with made-up tokens.
 *
 * @throws When the config file cannot be read, or git does not say what the repository holds
 */
export async function runMapOnText(options: MapOnText): Promise<RunResult> {
  const { map: name } = options;
  const configPath = fileURLToPath(options.config);
  const configDir = dirname(configPath);
  const maps = await configuredMaps(configPath);
  if (typeof maps === 'string') return unusable(maps);
  const config = maps[name];
  if (config === undefined) return unusable(`resources.maps has no \`${name}\` in ${configPath}.`);
  const absent = absentMapModule({ [name]: config }, configDir);
  if (absent !== undefined) return unusable(absent);
  return withParseDispatcher(async (dispatcher) => {
    const { loaded: [found], refused } = await loadMaps({ names: [name], maps, configDir, root: runRootOf(configDir), runJob: dispatcher.moduleJob, store: undefined });
    const answer = await found?.load();
    if (answer?.ok === true) return mapText(answer.map, options, name, dispatcher);
    const refusal = answer?.refusal ?? refused.get(name);
    if (refusal === undefined) throw new Error(`The map ${name} was neither loaded nor refused.`);
    return unusable(refusal.message, refusal.printed);
  }, { policy: { size: 1 } });
}
