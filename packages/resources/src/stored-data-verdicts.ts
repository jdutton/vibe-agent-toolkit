/**
 * Data-schema verdicts served from the projection store: the {@link VerdictSource} of a run that
 * holds one.
 *
 * A verdict is a function of its row set and its schema set alone, so it is filed in the store's
 * reduce tier (`dataSchemaVerdict`) under exactly those: the subject is the row set's identity (its
 * instance, variant and content key), the anchor the compiled schema's set digest
 * (`CompiledSchema.schemaSetDigest`), and the key the stored reduces' one key of both
 * (`reduceKeyOf`, over no calls). No path, collection or
 * specifier is in it, so one stored verdict serves every collection whose claim compiles to the same
 * schema set, and every message is rendered from it at report time.
 *
 * `open` reads every planned pair's stored document in one lookup, before any verdict is asked. A
 * pair whose answer is there under its own key, readable as every stored reduce's (`isKeyedByItsCalls`,
 * `parsedDocument` through `StoredDataVerdictSchema`), is served without loading a row; any other
 * pair is computed (and counted) by
 * `validateRowSet` (asked once per pair: `createClaimVerdicts` shares it across claims and paths),
 * and a document under its key that did not read back is replaced by the computed one. The source
 * holds a reduce stage of its own (`reduceStageOf`), files through the stored reduces' one filer
 * (`fileAnswer`), and `settle` writes it as they do (`flushReduces`): what was computed filed, what
 * was served re-stamped, with every key the run held before, in one write.
 *
 * Never filed: a run refusal (the loader rejects, and the next ask computes again), and a verdict
 * whose stored form would not read back equal to it (a non-finite or negative zero bound in its
 * params), counted `dataSchema.verdicts.unstorable`, so a served verdict never renders differently
 * from a computed one. Routing reasons, unadmitted paths and schema load
 * failures never reach a verdict source.
 */

import { isDeepStrictEqual } from 'node:util';

import { countWork } from '@vibe-agent-toolkit/utils';

import { type PlannedVerdict, type RowSetVerdict, validateRowSet, type VerdictSource, type VerdictsFor } from './collection-data-validation.js';
import { ROW_SET_ID_FIELDS, type RowSetId } from './projection/row-set-id.js';
import { reduceSubjectText, type ReduceCandidate, type ReduceSubjectId, type StoredReduceName } from './projection/store.js';
import type { StoreReads } from './projection/stored-reads.js';
import { fileAnswer, flushReduces, isKeyedByItsCalls, parsedDocument, reduceKeyOf, reduceStageOf } from './projection/stored-reduce.js';
import type { CompiledSchema } from './schema-loader.js';
import { StoredDataVerdictSchema, type StoredDataVerdictInput } from './schemas/stored-data-verdict.js';

/** The reduce tier's name for a data-schema verdict. */
const VERDICT_REDUCE: StoredReduceName = 'dataSchemaVerdict';

/** A verdict records no calls: it is a function of its subject and anchor alone. */
const NO_CALLS = '';

/** Where one verdict is filed: its subject and the key the stored answer must carry. */
interface VerdictSubject {
  readonly id: ReduceSubjectId;
  readonly key: string;
}

/**
 * The subject a pair's verdict is filed under: the row set's whole identity as printable text (every
 * field, in a JSON array: no NUL, which a store's text column may not hold) and the schema set's digest, keyed as every stored
 * reduce is.
 */
function subjectOf(rowSetId: RowSetId, compiled: CompiledSchema): VerdictSubject {
  const id: ReduceSubjectId = {
    reduce: VERDICT_REDUCE,
    subject: JSON.stringify(ROW_SET_ID_FIELDS.map((field) => rowSetId[field])),
    anchor: compiled.schemaSetDigest,
  };
  return { id, key: reduceKeyOf(id, NO_CALLS) };
}

/** What the store holds for one pair: a verdict that reads back, an answer under its key that does not, or nothing. */
type StoredLookup = { readonly verdict: RowSetVerdict } | 'unreadable' | 'absent';

/**
 * @returns What `candidates` hold under `subject`'s key, read as every stored reduce reads a
 *   candidate: readable only under the key of its calls (`isKeyedByItsCalls`), its document
 *   through the one strict read (`parsedDocument`)
 */
function storedLookup(candidates: readonly ReduceCandidate[] | undefined, subject: VerdictSubject): StoredLookup {
  const candidate = candidates?.find((each) => each.key === subject.key);
  if (candidate === undefined) return 'absent';
  const verdict = isKeyedByItsCalls(subject.id, candidate) ? parsedDocument(candidate.document, StoredDataVerdictSchema) : undefined;
  return verdict === undefined ? 'unreadable' : { verdict };
}

/**
 * @returns The document a computed verdict is filed as, or undefined when it would not read back
 *   equal to it. Typed as the stored schema's input, so a verdict whose fields have types no stored
 *   document can hold does not compile; a field the verdict gains is not caught by the type (an
 *   object type admits extra fields) but by the read back, which refuses it, so the verdict is
 *   never filed.
 */
function storedFormOf(verdict: RowSetVerdict): string | undefined {
  const stored: StoredDataVerdictInput = verdict;
  const text = JSON.stringify(stored);
  const read = parsedDocument(text, StoredDataVerdictSchema);
  return read !== undefined && isDeepStrictEqual(read, verdict) ? text : undefined;
}

/**
 * The verdict source of a run holding a store: served where the store holds the pair, computed and
 * filed where it does not.
 *
 * @param reads - The run's reads of its one store
 * @returns The source; `settle` throws whatever the store's write throws when it files a verdict
 */
export function storedVerdictSource(reads: StoreReads): VerdictSource {
  const stage = reduceStageOf({ reads });

  return {
    async open(planned: readonly PlannedVerdict[]): Promise<VerdictsFor> {
      const subjects = new Map<string, VerdictSubject>();
      for (const { rowSetId, compiled } of planned) {
        const subject = subjectOf(rowSetId, compiled);
        subjects.set(subject.key, subject);
      }
      const found = subjects.size === 0 ? new Map<string, readonly ReduceCandidate[]>() : await reads.reduces([...subjects.values()].map(({ id }) => id), 1);

      // Asked once per pair: `createClaimVerdicts` shares a pair's completed verdict across its claims and paths.
      return async (rowSetId, compiled, loadRows) => {
        const subject = subjectOf(rowSetId, compiled);
        const stored = storedLookup(found.get(reduceSubjectText(subject.id)), subject);
        if (typeof stored === 'object') {
          countWork('dataSchema.verdicts.served', 1);
          stage.held.add(subject.key);
          return stored.verdict;
        }
        // A document under the key that did not read back is replaced, never re-stamped.
        if (stored === 'unreadable') stage.unreadable.add(subject.key);
        // A run refusal rejects here: nothing is filed, and the next ask computes again.
        const verdict = await validateRowSet(rowSetId, compiled, loadRows);
        const document = storedFormOf(verdict);
        if (document === undefined) countWork('dataSchema.verdicts.unstorable', 1);
        else fileAnswer(stage, { ...subject.id, calls: NO_CALLS, document, rows: {} });
        return verdict;
      };
    },

    async settle(): Promise<void> {
      await flushReduces(stage);
      // Counted once the write resolved (a write that rejects files nothing): the verdicts handed to
      // the store to file, one another writer filed first included (the store then re-stamps it).
      if (stage.writes.length > 0) countWork('dataSchema.verdicts.written', stage.writes.length);
    },
  };
}
