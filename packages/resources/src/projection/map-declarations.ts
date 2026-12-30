/**
 * What the module of an adopter's map declares, kept in the store, so a run that is served all of a map's rows compiles
 * and runs none of its code.
 *
 * It is a stored reduce (`mapDeclaration`, computed by `map-declaration-subject.ts`), filed under the module's path, its
 * text and the runtime, with every file the module was made of and a digest of each one's text. It is served only while
 * each of those files still reads the same. An import names one exact path, so none can come to mean another file while
 * they do. A module that could not be used is not filed: each run says again why.
 *
 * What removes a record: the reduce tier's own byte budget, which lets the oldest answers go first. A served record is
 * stamped again on each run, so that of a module that is gone, or was edited, grows old and leaves.
 */

import { createCallRecorder, encodeCalls } from '@vibe-agent-toolkit/utils/recorded-calls';

import { type DeclaredByMap, declaredBy, MapDeclarationSchema } from '../modules/declaration.js';
import type { ModuleFiles } from '../modules/files.js';

import { declareMap, digestOf, MODULE_FILE, moduleFileAnswers, type ModuleLoad } from './map-declaration-subject.js';
import { reduceSubjectText, type ReduceSubjectId } from './store.js';
import type { StoreReads } from './stored-reads.js';
import { fileAnswer, flushReduces, holdingCandidate, readableCandidates, REDUCE_CANDIDATE_LIMIT, reduceKeyOf, reduceStageOf } from './stored-reduce.js';

/** The store of a run, and the digest of the runtime it is on, which what a module declares may depend on. */
export interface MapStore {
  readonly reads: StoreReads;
  readonly runtimeDigest: string;
}

/** A module's declaration, and what identifies the code that gave it. */
export interface DeclaredModule {
  readonly declared: DeclaredByMap;
  /** Of the text of each file the module is made of, beside its path, and of which one is the module. */
  readonly codeDigest: string;
}

/** Reads each file once in a run, so that what is digested is what is compiled. */
export function readingOnce(files: ModuleFiles): ModuleFiles {
  const read = new Map<string, ReturnType<ModuleFiles['read']>>();
  return {
    read: (path) => {
      const known = read.get(path) ?? files.read(path);
      read.set(path, known);
      return known;
    },
  };
}

const codeDigestOf = (module: string, calls: string): string => digestOf([module, calls]);

/** The declarations of one run's maps. */
interface StoredDeclarations {
  served(module: string): DeclaredModule | undefined;
  /** Loads a module over the files it is handed, and files what it declares, once however many maps it serves. */
  load<Refused extends { readonly ok: false }>(module: string, load: (files: ModuleFiles) => Promise<ModuleLoad<Refused>>): Promise<{ readonly loaded: ModuleLoad<Refused>; readonly codeDigest: string }>;
  settle(): Promise<void>;
}

/**
 * Looks up what each of these modules declared.
 *
 * @param files - Each reads the same however often it is read, as through {@link readingOnce}
 * @param store - With none, nothing is served and nothing filed
 */
export async function storedDeclarations(modules: readonly string[], files: ModuleFiles, store: MapStore | undefined): Promise<StoredDeclarations> {
  const stage = reduceStageOf({ reads: store?.reads });
  const answers = moduleFileAnswers(files);
  const subjects = new Map<string, ReduceSubjectId>();
  for (const module of store === undefined ? [] : modules) {
    const text = answers[MODULE_FILE](module);
    if (text !== null) subjects.set(module, { reduce: 'mapDeclaration', subject: JSON.stringify([module, text]), anchor: store?.runtimeDigest ?? '' });
  }
  const found = store === undefined || subjects.size === 0 ? undefined : await store.reads.reduces([...subjects.values()], REDUCE_CANDIDATE_LIMIT);
  // Looked at now, not when asked, so a load knows which record it must replace.
  const served = new Map([...subjects].flatMap(([module, id]): [string, DeclaredModule][] => {
    const candidates = readableCandidates(id, found?.get(reduceSubjectText(id)) ?? [], { kinds: [MODULE_FILE], document: MapDeclarationSchema, unreadable: stage.unreadable });
    const holding = holdingCandidate(candidates, answers);
    if (holding === undefined) return [];
    stage.held.add(holding.candidate.key);
    return [[module, { declared: declaredBy(holding.document), codeDigest: codeDigestOf(module, holding.candidate.calls) }]];
  }));
  return {
    served: (module) => served.get(module),
    load: async (module, load) => {
      const recorder = createCallRecorder(answers);
      const { loaded, document } = await declareMap({
        read: (path) => {
          recorder.ask(MODULE_FILE, path);
          return files.read(path);
        },
        load,
      });
      const calls = encodeCalls(recorder.calls());
      const id = subjects.get(module);
      if (id !== undefined && document !== undefined && !stage.held.has(reduceKeyOf(id, calls))) fileAnswer(stage, { ...id, calls, document, rows: {} });
      return { loaded, codeDigest: codeDigestOf(module, calls) };
    },
    settle: () => flushReduces(stage),
  };
}
