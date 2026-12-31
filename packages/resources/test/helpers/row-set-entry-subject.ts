/**
 * Each entry's files and stage under the entry contract, whatever store it runs over.
 */

import { DATA_CONSUMERS } from '../../src/projection/data-extractor.js';
import { runDataStageWithReads } from '../../src/projection/data-stage.js';
import { dataRoutingFor } from '../../src/projection/router.js';
import type { RowSetDemand, RowSetInstanceDescriptor } from '../../src/projection/row-set-instances.js';
import { TS_CONSUMERS } from '../../src/projection/ts-extractor.js';

import { EVERYTHING, extractorOf, staged, stageInput } from './data-stage-fixture.js';
import { outlineOf } from './outline-entry.js';
import type { EntrySubject } from './row-set-entry-contract.js';

const JSON_FILES = {
  good: { path: 'good.json', text: '{"a":1,"b":{"c":[true]}}' },
  other: { path: 'other.json', text: '{"d":"other"}' },
  broken: { path: 'broken.json', text: '{"a":' },
};

/** Each entry's files: one the list names without files fails the suite, never skips it. */
const FILES: Readonly<Record<string, EntrySubject['files']>> = {
  data: JSON_FILES,
  outline: JSON_FILES,
  ts: {
    good: { path: 'good.ts', text: 'import a from \'./a.js\';\nexport const b = a;\n' },
    other: { path: 'other.ts', text: 'import { c } from \'./c.js\';\nexport { c };\n' },
    broken: { path: 'broken.ts', text: 'const = ;\n' },
  },
};

/** Every JSON file routed, the names above included. */
const ROUTING = dataRoutingFor({ resources: { extractors: { data: { include: ['**/*.json'] } } } });

/** A demand for every table of one entry, and for no other relation. */
function demandOf(entry: RowSetInstanceDescriptor): RowSetDemand {
  return { ...EVERYTHING, tables: entry.tables.map(({ key }) => key), dataRoutes: false, dataValues: false };
}

/** The in-thread extractor with the supplied entry's consumer beside the production ones. */
const EXTRACTOR = extractorOf(undefined, { data: { ...DATA_CONSUMERS, outline: outlineOf }, ts: TS_CONSUMERS });

/**
 * One entry as the contract takes it.
 *
 * @param entry - The entry
 * @param entries - Every instance the stage is handed, the entry among them
 * @param store - How the contract opens a store, and what a statement answers over it
 * @returns The subject
 * @throws Error When the entry has no files here
 */
export function entrySubjectOf(entry: RowSetInstanceDescriptor, entries: readonly RowSetInstanceDescriptor[], store: Pick<EntrySubject, 'open' | 'answer'>): EntrySubject {
  const files = FILES[entry.instance];
  if (files === undefined) throw new Error(`the "${entry.instance}" entry has no files under the contract`);
  return {
    entry,
    files,
    ...store,
    stage: async (realized, held) => {
      const input = stageInput(realized, { demand: demandOf(entry), routing: ROUTING, extractor: EXTRACTOR, ...(held === undefined ? {} : { store: held }) });
      const { result, routes } = await runDataStageWithReads(input, entries);
      return { result: staged(result), routes: routes.get(entry.instance) ?? [] };
    },
  };
}
