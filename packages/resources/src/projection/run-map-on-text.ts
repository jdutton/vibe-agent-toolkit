/** `runMapOnText`: one of an adopter's maps on one text, set up as config sets it up, for a test of the adopter's. */

import type { MapKind } from '@vibe-agent-toolkit/schema/module-types';

import { type LoadedMap, reads } from '../modules/load-map.js';
import { mapFile, type MapOutcome } from '../modules/map-file.js';
import { type ParseDispatcher, withParseDispatcher } from '../parse-dispatcher.js';

import { BLOB_NOT_TEXT } from './blob-condition-codes.js';
import { runRootOf } from './identity.js';
import { filesOfModules, loadMaps, unwatched } from './map-loading.js';
import { failedWith, gave, namedInConfig, type RunResult, unusable } from './named-in-config.js';

interface MapOnText {
  readonly config: URL;
  readonly map: string;
  readonly kind: MapKind;
  readonly text: string;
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
  return outcome.state === 'facts' ? gave(outcome.rows, outcome.printed) : failedWith(outcome);
}

/**
 * Runs one map on `text`, with the module and the parameters that `config`, the adopter's config file, gives it. It
 * routes nothing and stores nothing, and having no path it withholds nothing: test with made-up tokens.
 *
 * @throws When the config file cannot be read, or git does not say what the repository holds
 */
export async function runMapOnText(options: MapOnText): Promise<RunResult> {
  const { map: name } = options;
  const inConfig = await namedInConfig(options.config, 'maps', name);
  if (!inConfig.ok) return unusable(inConfig.message);
  const { configs: maps, configDir } = inConfig;
  return withParseDispatcher(async (dispatcher) => {
    const { loaded: [found], refused } = await loadMaps({ names: [name], maps, configDir, around: filesOfModules(() => ({ root: runRootOf(configDir), isCrawled: false }), () => 'look'), runJob: dispatcher.moduleJob, store: undefined, loading: unwatched });
    const answer = await found?.load();
    if (answer?.ok === true) return mapText(answer.map, options, name, dispatcher);
    const refusal = answer?.refusal ?? refused.get(name);
    if (refusal === undefined) throw new Error(`The map ${name} was neither loaded nor refused.`);
    return unusable(refusal.message, refusal.printed);
  }, { policy: { size: 1 } });
}
