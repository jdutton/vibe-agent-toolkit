/**
 * Collection data-schema validation: one verdict per (claimed file, claim), rendered to issues only
 * when reported.
 *
 * A verdict is structured and carries no value from the file (Ajv's structural fields, lines and
 * the document index, or a structured reason), and no specifier, mode or prose: the message is
 * rendered from the verdict plus the claiming collection's specifier and mode at report time, so a
 * verdict can be stored per row set and schema set and served to any collection.
 *
 * The verdict seam ({@link VerdictsFor}) is asked by row set id, before anything is extracted, with
 * a lazy loader of the row set's rows: everything that is a property of the row set (its errors, a
 * parse defect, a repeated YAML key) is answered behind it, so a store of verdicts can wrap it and
 * answer without loading a row. Everything else is decided in front of it: routing (config-dependent),
 * a path no file was admitted for, and the run's refusals (a file gone or changed under the run, a
 * worker that died), which the loader raises rather than answers, so nothing wrapping the seam can
 * store one.
 *
 * Extraction sits behind a seam (`extract`), so this module never reads or parses a file itself.
 */

import { createRegistryIssue, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, countWork, issueLocation, mapWithConcurrency, VatError } from '@vibe-agent-toolkit/utils';

import type { ContentKey } from './content-key.js';
import { type DataSchemaError, validateDataDocuments } from './data-schema-validator.js';
import type { DataClaim } from './projection/data-claims.js';
import { type DataDocumentValue, type ReassemblyNode, reassembleDocuments } from './projection/data-reassembly.js';
import { type NoRowsCause, pairFailureWords, type PairFailureCode, type RoutedFaultClass } from './projection/data-stage.js';
import type { Position } from './projection/line-index.js';
import { type DataRouting, dataRouteDecision } from './projection/router.js';
import { type RowSetId, rowSetIdOf } from './projection/row-set-id.js';
import { schemaErrorMessage } from './schema-error-message.js';
import type { CompiledSchema, LoadedSchema } from './schema-loader.js';
import type { DataConditionRow, DataDocumentRow } from './schemas/projection-data.js';

/** A path one or more declaring collections claim, with its claims in collection order. */
export interface ClaimedPath {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly claims: readonly DataClaim[];
}

/** A claimed path the registry admitted as a file. */
export interface ClaimedFile extends ClaimedPath {
  /** The content key its admission recorded: the row set it is extracted as, and what its bytes must still key to. */
  readonly contentKey: ContentKey;
}

/** Why a claimed path was met and no file admitted for it: a link VAT does not follow, or a file the run could not admit. */
export type UnadmittedReason = { readonly kind: 'symlink' } | { readonly kind: 'unreadable'; readonly code: string };

/** A claimed path the registry admitted no file for, and why. */
export interface UnadmittedClaimedPath extends ClaimedPath {
  readonly reason: UnadmittedReason;
}

/**
 * Why extracting a claimed file gave no rows: the data stage's state and code, the line and column a
 * document defect was placed at, the filesystem fault a read met, and whether the file's bytes or
 * the run decided it. Never the stage's prose, which can quote the file.
 */
interface ExtractionFailure {
  readonly state: 'defective' | 'refused';
  readonly code: PairFailureCode;
  readonly at?: Position;
  /** The filesystem fault, when the read met one: rendered with its own words and fix. */
  readonly fault?: RoutedFaultClass;
  /** Why it has no rows: for a parse limit, which limit it is past. */
  readonly cause: NoRowsCause;
  /** `bytes`: every run over the same bytes fails the same way. `run`: a rerun may not. */
  readonly decidedBy: 'bytes' | 'run';
}

/** The condition columns a row set's key repeats are read from. */
type KeyCondition = Pick<DataConditionRow, 'doc' | 'seq' | 'node' | 'code' | 'line' | 'column'>;

/** The rows one claimed file was extracted as: its documents, nodes and conditions. */
interface ClaimRows {
  readonly documents: readonly Pick<DataDocumentRow, 'doc'>[];
  readonly nodes: readonly ReassemblyNode[];
  readonly conditions: readonly KeyCondition[];
}

/**
 * Where a YAML mapping first repeats a key as YAML compares keys (`duplicate-key`), or first holds
 * two keys YAML holds apart that the rows key alike (`indistinct-keys`): at the later key.
 */
interface KeyRepeat {
  readonly kind: 'duplicate-key' | 'indistinct-keys';
  readonly at: Position;
}

/** What extracting one claimed file answers: its rows, or the stage's failure. */
export type ClaimExtraction = { readonly rows: ClaimRows } | { readonly failure: ExtractionFailure };

/** A defect in a row set's bytes that left it no rows: its state, code and position. */
type RowSetDefect = Omit<ExtractionFailure, 'decidedBy'>;

/** Why a row set has no value to validate: a property of its bytes alone. */
export type RowSetReason = KeyRepeat | ({ readonly kind: RowSetDefect['state'] } & Omit<RowSetDefect, 'state'>);

/** Why a claimed path has no value to validate: a code and a position, never prose or a value from the file. */
export type UnvalidatedReason =
  | RowSetReason
  | UnadmittedReason
  | { readonly kind: 'excluded' }
  | { readonly kind: 'credentials' }
  | { readonly kind: 'allowlist' }
  | { readonly kind: 'no-parser'; readonly extension: string };

/** A value checked against a schema: how many documents it holds, and their errors. */
interface CheckedVerdict {
  readonly kind: 'checked';
  readonly documents: number;
  readonly errors: readonly DataSchemaError[];
}

/** One row set's verdict against one schema. Plain data: it survives a JSON round trip unchanged. */
export type RowSetVerdict = CheckedVerdict | { readonly kind: 'unvalidated'; readonly reason: RowSetReason };

/** One claim's verdict on one path. Plain data: it survives a JSON round trip unchanged. */
export type ClaimVerdict = CheckedVerdict | { readonly kind: 'unvalidated'; readonly reason: UnvalidatedReason };

/** A row set's rows, or the defect in its bytes that left it none: what a {@link VerdictsFor} loader answers. */
export type RowSetLoad = { readonly rows: ClaimRows } | { readonly defect: RowSetDefect };

/**
 * THE verdict seam: a row set, by id, and a compiled schema to the row set's verdict. The rows are
 * loaded only through `loadRows`, which rejects when the run (never the bytes) refused the file: a
 * seam lets that rejection through and never answers it, so a verdict is a function of the row set
 * id and the schema alone.
 */
export type VerdictsFor = (rowSetId: RowSetId, compiled: CompiledSchema, loadRows: () => Promise<RowSetLoad>) => Promise<RowSetVerdict>;

/** A row set with a value: its reassembled documents. Memoized per loaded rows, so claims sharing a file reassemble it once. */
type RowSetValue = { readonly documents: readonly DataDocumentValue[] } | { readonly reason: RowSetReason };

const VALUES = new WeakMap<ClaimRows, RowSetValue>();

/**
 * The first key repeat a YAML row set's extractor recorded, read from its conditions in document
 * and report order: a `DATA_YAML_DUPLICATE_KEY` (YAML's own key comparison, decided on the parsed
 * document) is a `duplicate-key`; a `DATA_DUPLICATE_KEY` (the rows' text comparison) with none at
 * its node is two keys YAML holds apart that the rows key alike, `indistinct-keys`.
 */
function yamlKeyRepeatAt(conditions: readonly KeyCondition[]): KeyRepeat | undefined {
  const nodeOf = ({ doc, node }: KeyCondition): string => `${String(doc)}:${String(node)}`;
  const yamlRepeats = new Set(conditions.filter(({ code }) => code === 'DATA_YAML_DUPLICATE_KEY').map(nodeOf));
  const ordered = conditions.toSorted((left, right) => left.doc - right.doc || left.seq - right.seq);
  for (const condition of ordered) {
    const at = { line: condition.line, column: condition.column };
    if (condition.code === 'DATA_YAML_DUPLICATE_KEY') return { kind: 'duplicate-key', at };
    if (condition.code === 'DATA_DUPLICATE_KEY' && !yamlRepeats.has(nodeOf(condition))) return { kind: 'indistinct-keys', at };
  }
  return undefined;
}

/** A row set's value: a repeated or indistinct YAML key as its reason, else its reassembled documents. */
function valueOfRows(rows: ClaimRows, variant: RowSetId['variant']): RowSetValue {
  let value = VALUES.get(rows);
  if (value === undefined) {
    const repeat = variant === 'yaml' ? yamlKeyRepeatAt(rows.conditions) : undefined;
    value = repeat === undefined ? { documents: reassembleDocuments(rows) } : { reason: repeat };
    VALUES.set(rows, value);
  }
  return value;
}

/** The seam computed: load the rows, answer a defect or a repeated key, else validate the reassembled documents. */
export const validateRowSet: VerdictsFor = async (rowSetId, compiled, loadRows) => {
  const loaded = await loadRows();
  if ('defect' in loaded) {
    const { state, ...defect } = loaded.defect;
    return { kind: 'unvalidated', reason: { kind: state, ...defect } };
  }
  const value = valueOfRows(loaded.rows, rowSetId.variant);
  if ('reason' in value) return { kind: 'unvalidated', reason: value.reason };
  return { kind: 'checked', documents: value.documents.length, errors: validateDataDocuments(value.documents, compiled) };
};

/** One claim's verdict on one claimed file, against the claim's compiled schema. */
export type ClaimVerdictOf = (file: ClaimedFile, compiled: CompiledSchema) => Promise<ClaimVerdict>;

/** The variants the extraction seam reads a whole value from. */
type ExtractedVariant = 'json' | 'jsonc' | 'yaml';

/** What {@link createClaimVerdicts} is built over. */
interface ClaimSeams {
  readonly routing: DataRouting;
  readonly extract: (file: ClaimedFile, rowSetId: RowSetId) => Promise<ClaimExtraction>;
  readonly verdictsFor: VerdictsFor;
}

/** The code of a row loader's rejection when the run, not the bytes, refused the file. */
const DATA_CLAIM_RUN_REFUSED = 'DATA_CLAIM_RUN_REFUSED';

/** A row loader's rejection when the run, not the bytes, refused the file: decided in front of the seam. */
class RunRefusal extends VatError {
  readonly reason: UnvalidatedReason;

  constructor(path: string, { state, ...defect }: RowSetDefect) {
    super(DATA_CLAIM_RUN_REFUSED, `'${path}' was refused by the run (${defect.code}), not by its bytes`);
    this.name = 'RunRefusal';
    this.reason = { kind: state, ...defect };
  }
}

/**
 * Where routing sends a claimed file: the variant it is extracted as, or why it is not (decided by
 * config alone, before anything is read).
 *
 * @throws An `Error` naming the path when routing answers `unrouted`: the claim decider never claims
 *   a path the router leaves unrouted
 */
function routeOf(file: ClaimedFile, routing: DataRouting): { readonly variant: ExtractedVariant } | { readonly reason: UnvalidatedReason } {
  const decision = dataRouteDecision(file.relativePath, routing);
  if ('variant' in decision) {
    if (decision.variant === 'ini' || decision.variant === 'yarnrc') return { reason: { kind: 'allowlist' } };
    return { variant: decision.variant };
  }
  switch (decision.unrouted) {
    case 'no-parser':
      return { reason: { kind: 'no-parser', extension: decision.extension } };
    case 'excluded':
    case 'credentials':
      return { reason: { kind: decision.unrouted } };
    case 'unrouted':
      throw new Error(`'${file.relativePath}' is claimed by a collection's dataSchema, yet data routing leaves it unrouted: the claim decider and the router disagree`);
  }
}

/**
 * Build the per-claim verdict function. A file is routed ({@link routeOf}) per claim, by config
 * alone; a routed file's verdict is asked of {@link ClaimSeams.verdictsFor} by its row set id with a
 * loader that extracts it at most once however many claims load it (memoized by absolute path,
 * counted as `dataSchema.extracted`). A run refusal the loader raises becomes the claim's verdict
 * here. Every call is one verdict, counted as `dataSchema.validated`.
 *
 * @throws From a verdict: an `Error` naming the path when routing answers `unrouted` for a claimed file
 */
export function createClaimVerdicts(seams: ClaimSeams): ClaimVerdictOf {
  const loads = new Map<string, Promise<RowSetLoad>>();

  const extractOnce = async (file: ClaimedFile, rowSetId: RowSetId): Promise<RowSetLoad> => {
    countWork('dataSchema.extracted', 1);
    const extraction = await seams.extract(file, rowSetId);
    if (!('failure' in extraction)) return extraction;
    const { decidedBy, ...defect } = extraction.failure;
    if (decidedBy === 'run') throw new RunRefusal(file.relativePath, defect);
    return { defect };
  };

  const loaderOf = (file: ClaimedFile, rowSetId: RowSetId) => (): Promise<RowSetLoad> => {
    let load = loads.get(file.absolutePath);
    if (load === undefined) {
      load = extractOnce(file, rowSetId);
      loads.set(file.absolutePath, load);
    }
    return load;
  };

  return async (file, compiled) => {
    const route = routeOf(file, seams.routing);
    countWork('dataSchema.validated', 1);
    if ('reason' in route) return { kind: 'unvalidated', reason: route.reason };
    const rowSetId = rowSetIdOf(file.contentKey, 'data', route.variant);
    try {
      return await seams.verdictsFor(rowSetId, compiled, loaderOf(file, rowSetId));
    } catch (error) {
      if (error instanceof RunRefusal) return { kind: 'unvalidated', reason: error.reason };
      throw error;
    }
  };
}

/** A position in words. */
function atText(at: Position): string {
  return `at line ${String(at.line)}, column ${String(at.column)}`;
}

/** The reason clause of a `DATA_SCHEMA_UNVALIDATED` message. */
function reasonText(reason: UnvalidatedReason): string {
  switch (reason.kind) {
    case 'excluded':
      return 'resources.extractors.data.exclude routes it away';
    case 'credentials':
      return 'it is a credentials file, whose values VAT never extracts';
    case 'allowlist':
      return 'it is read through a key allowlist, so its value is partial';
    case 'symlink':
      return 'it is a symbolic link, which VAT does not follow';
    case 'unreadable':
      return `the run could not admit it (${reason.code}), so VAT holds none of its bytes`;
    case 'no-parser':
      return `no parser for ${reason.extension} yet`;
    case 'duplicate-key':
      return `a key repeats ${atText(reason.at)}, and YAML requires the keys of a mapping to be unique`;
    case 'indistinct-keys':
      return `the key ${atText(reason.at)} and an earlier key of its mapping are two keys to YAML, but VAT's data facts key them alike (by the same text), so VAT cannot tell them apart`;
    case 'defective':
    case 'refused': {
      const at = reason.at === undefined ? '' : ` ${atText(reason.at)}`;
      return `${reason.kind} ${reason.code}${at}: ${pairFailureWords(reason)}`;
    }
  }
}

/**
 * Render one claim's verdict on one file as issues: one `DATA_SCHEMA_ERROR` per schema error, or one
 * `DATA_SCHEMA_UNVALIDATED` naming why the file has no value to validate.
 *
 * @param baseDir - The project root issue locations are relative to
 */
export function renderClaimVerdict(file: ClaimedPath, claim: DataClaim, verdict: ClaimVerdict, baseDir: string): ValidationIssue[] {
  const location = issueLocation(file.absolutePath, baseDir);
  if (verdict.kind === 'unvalidated') {
    const { reason } = verdict;
    const message = `'${file.relativePath}' is claimed by collection '${claim.collection}' (validation.dataSchema) and has no value to validate: ${reasonText(reason)}.`;
    const position = 'at' in reason ? reason.at : undefined;
    const at = position === undefined ? {} : { line: position.line, column: position.column };
    return [createRegistryIssue('DATA_SCHEMA_UNVALIDATED', message, { location, ...at })];
  }
  const context = { mode: claim.validation.mode ?? 'permissive', schemaPath: claim.dataSchema } as const;
  return verdict.errors.map((error) => {
    const prefix = verdict.documents > 1 ? `Document ${String(error.doc + 1)} of ${String(verdict.documents)}: ` : '';
    const message = prefix + schemaErrorMessage('Data', error.instancePath || '(root)', undefined, error, context);
    return createRegistryIssue('DATA_SCHEMA_ERROR', message, {
      location,
      line: error.line,
      ...(error.instancePath === '' ? {} : { field: error.instancePath }),
    });
  });
}

/** What {@link validateClaimedData} validates. */
interface ClaimedDataInput {
  readonly files: readonly ClaimedFile[];
  /** The claimed paths no file was admitted for: each claim's verdict is the path's reason. */
  readonly unadmitted: readonly UnadmittedClaimedPath[];
  /** The collections declaring `validation.dataSchema`, in config order. */
  readonly declared: readonly string[];
  readonly verdictOf: ClaimVerdictOf;
  readonly schemaFor: (claim: DataClaim) => LoadedSchema;
  /** Whether a declared collection no path's claims name is reported (`DATA_SCHEMA_INERT`). */
  readonly inert: 'report' | 'skip';
  /** The project root issue locations are relative to. */
  readonly baseDir: string;
}

/** One claim's issues on one file: its schema's load failure at line 1, else its rendered verdict. */
async function claimIssues(file: ClaimedFile, claim: DataClaim, input: ClaimedDataInput): Promise<ValidationIssue[]> {
  const loaded = input.schemaFor(claim);
  if (loaded.ok) return renderClaimVerdict(file, claim, await input.verdictOf(file, loaded.compiled), input.baseDir);
  const message = `Failed to load or parse data schema '${claim.dataSchema}': ${loaded.error.withinSchema}`;
  return [createRegistryIssue('DATA_SCHEMA_ERROR', message, { location: issueLocation(file.absolutePath, input.baseDir), line: 1 })];
}

/**
 * Validate every claimed file against each claim's schema, files in order and claims in collection
 * order, at most `FS_CONCURRENCY` verdicts in flight at once. A claim whose schema fails to load is
 * one `DATA_SCHEMA_ERROR` at line 1, and no verdict is asked for. Then each claim of a claimed path
 * no file was admitted for is one `DATA_SCHEMA_UNVALIDATED`. Then, under `inert: 'report'`, one
 * `DATA_SCHEMA_INERT` per declared collection no path's claims name.
 */
export async function validateClaimedData(input: ClaimedDataInput): Promise<ValidationIssue[]> {
  const pairs = input.files.flatMap((file) => file.claims.map((claim) => ({ file, claim })));
  // Bounded: a project can claim thousands of files, and each extraction reads its file whole.
  const perClaim = await mapWithConcurrency(pairs, ({ file, claim }) => claimIssues(file, claim, input));
  const issues: ValidationIssue[] = [];
  for (const claimed of perClaim) appendAll(issues, claimed);
  for (const path of input.unadmitted) {
    const verdict: ClaimVerdict = { kind: 'unvalidated', reason: path.reason };
    for (const claim of path.claims) appendAll(issues, renderClaimVerdict(path, claim, verdict, input.baseDir));
  }
  if (input.inert === 'skip') return issues;
  const claiming = new Set([...input.files, ...input.unadmitted].flatMap(({ claims }) => claims.map(({ collection }) => collection)));
  for (const name of input.declared) {
    if (claiming.has(name)) continue;
    const message = `Collection '${name}' declares validation.dataSchema but claims no data file in this run, so its schema validates nothing.`;
    issues.push(createRegistryIssue('DATA_SCHEMA_INERT', message, { field: `resources.collections.${name}.validation.dataSchema` }));
  }
  return issues;
}
