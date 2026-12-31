/**
 * The row-set instances the one row-set stage (`data-stage.ts`) drives: each instance's identity,
 * its routing decision, the parser its rows come from, its tables and head table, its routes
 * relation, and the finding and remedy a routed pair with no rows gets. The stage routes, resolves,
 * reads coverage, extracts, writes, reads back and states every pair through these.
 *
 * Adding an instance is a descriptor here (and its tables and derived relations in the registries),
 * never a copy of the stage's path.
 */

import type { NonOverridableCode } from '@vibe-agent-toolkit/schema';

import type { ContentKey } from '../content-key.js';
import type { ParseDispatcher } from '../parse-dispatcher.js';
import { DATA_INSTANCE } from '../schemas/projection-data.js';
import { TS_INSTANCE } from '../schemas/projection-ts.js';

import type { ColumnRoles } from './column-kinds.js';
import type { ExtractedDataRows } from './data-extractor.js';
import { DERIVED_TABLES, isRowSetTable, storedRelationSpecs, type RowSetTableEntry } from './derived-table-registry.js';
import type { RowOrderSource } from './export.js';
import type { PlacedPath } from './extent-roots.js';
import { dataCredentialFileFindings, dataRouteFor, routingEmptiness, tsCredentialFileFindings, tsRouteDecision, type DataRouting, type RealizedExtents, type TsRouting } from './router.js';
import { BUILT_IN_DIGESTS, ROW_SET_INSTANCE_FIELDS, rowSetIdOf, type RowSetInstanceField, type RowSetDigests, type RowSetId, type RowSetInstanceId } from './row-set-id.js';
import type { RowSetRowTypes, RowSetTableName } from './row-set-table-registry.js';
import type { ExtractedTsRows } from './ts-extractor.js';

/** Each built-in instance's static routing, from the project config. */
export interface RowSetRoutings {
  readonly data: DataRouting;
  readonly ts: TsRouting;
}

/** The extractions the stage dispatches: the run's parse dispatcher's row-set jobs. */
export type RowSetExtractor = Pick<ParseDispatcher, 'rowSets'>;

/** Which row-set relations a run's statements name, of every instance. */
export interface RowSetDemand {
  /** The named row-set tables of every instance, by key, in registry order. */
  readonly tables: readonly string[];
  /** Whether `data__routes` is named. */
  readonly dataRoutes: boolean;
  /** Whether `data__values` is named. */
  readonly dataValues: boolean;
  /** Whether `ts__routes` is named. */
  readonly tsRoutes: boolean;
  /** Whether `ts_imports` is named. */
  readonly tsImports: boolean;
  /** Whether a workspace relation (`workspace_packages`, ...) is named: the workspace step runs over the `data` instance. */
  readonly workspace: boolean;
  /** Whether a `tsconfig_*` relation is named: the tsconfig step runs over the `data` instance. */
  readonly tsconfig: boolean;
  /**
   * Whether `ts_import_targets`, `ts_program_files` or `ts_import_conditions` is named: the
   * TypeScript resolve step runs after the tsconfig step, over the `ts` instance's rows, the
   * workspace step's links and the tsconfig step's parsed configs, so it stages both instances and
   * runs both steps (whose own relations are published only when named).
   */
  readonly tsResolve: boolean;
}

/** One extraction's rows by table key, minus the `blob` and `variant` the stage adds. */
export type ExtractedTables = Readonly<Record<string, readonly object[]>>;

/** A built-in table's rows as its extraction gives them. */
export type ExtractedRowsOf<Table extends RowSetTableName> = readonly Omit<RowSetRowTypes[Table], 'blob' | 'variant'>[];

/** One table of an instance, as the stage reads it: its key and SQL name, whether it is the head, and its row order. */
export interface RowSetInstanceTable extends RowOrderSource {
  /** The key its rows are carried under. */
  readonly key: string;
  /** Its SQL name. */
  readonly name: string;
  /** Whether it is the instance's head table: one row per stored row set. */
  readonly head: boolean;
  /** Which of its columns hold a file's text: what a store refuses of a file whose text is withheld. */
  readonly columnRoles: ColumnRoles;
}

/** What a routed pair with no rows is, to its instance: what its one finding says. */
export interface NoRowsFinding {
  /** The lane-owned finding code, never overridable. */
  readonly code: Extract<NonOverridableCode, `${string}_FILE_NO_ROWS`>;
  /** The relations the finding says answer without the file. */
  readonly answering: string;
  /** The one config mechanism every remedy ends on. */
  readonly routeAway: string;
}

/**
 * One row-set instance, as the stage drives it. The stage knows an instance by this alone: its
 * identity, its tables and its routing are the descriptor's to say.
 */
export interface RowSetInstanceDescriptor extends RowSetDigests {
  /** The instance's name: a part of every one of its row sets' identities, and the consumer its jobs name. */
  readonly instance: string;
  /** The parser its rows come from: two instances reading one file by one parser, as one variant, share its parse. */
  readonly parser: RowSetInstanceId;
  /** Every table of the instance, in registry order, its head among them. */
  readonly tables: readonly RowSetInstanceTable[];
  /** The derived relation naming every routed pair and its state (`<instance>__routes`). */
  readonly routesRelation: string;
  readonly noRows: NoRowsFinding;
  /**
   * Whether a route must be git content: a realization the forced filesystem crawl found that git
   * does not hold (an ignored file) is never routed.
   */
  readonly gitContentOnly: boolean;
  /**
   * Whether a demand names a relation made from the instance's rows, its tables aside.
   *
   * @param demand - What the run's statements name
   */
  derivedDemanded(demand: RowSetDemand): boolean;
  /**
   * The variant a path is read as, by the instance's routing, or undefined when it is not routed:
   * one of its parser's own variants.
   *
   * @param file - The path, with its root
   * @param routings - Every built-in instance's routing
   */
  variantOf(file: PlacedPath, routings: RowSetRoutings): string | undefined;
  /**
   * Why routing this many paths is a config error, or undefined when it is not.
   *
   * @param routed - How many paths of the run's extent it routed
   * @param routings - Every built-in instance's routing
   * @param projection - The run's extent
   */
  emptiness(routed: number, routings: RowSetRoutings, projection: RealizedExtents): string | undefined;
  /**
   * One extraction's rows by the instance's table keys, every table present.
   *
   * @param rows - What the instance's consumer answered (`DATA_CONSUMERS`, `TS_CONSUMERS`)
   */
  tablesOf(rows: object): ExtractedTables;
}

/** @returns Every table of one built-in instance, in registry order */
function builtInTables(instance: RowSetInstanceId): RowSetTableEntry[] {
  return storedRelationSpecs().filter(isRowSetTable).filter((spec) => spec.instance === instance);
}

/** The `data` instance: JSON, JSONC, JSON Lines, YAML, `.npmrc` and `.yarnrc.yml` files. */
const DATA_DESCRIPTOR: RowSetInstanceDescriptor = {
  instance: DATA_INSTANCE,
  ...BUILT_IN_DIGESTS,
  parser: 'data',
  tables: builtInTables(DATA_INSTANCE),
  routesRelation: DERIVED_TABLES.dataRoutes.name,
  noRows: { code: 'DATA_FILE_NO_ROWS', answering: 'Every data__* relation', routeAway: 'route it away with resources.extractors.data.exclude' },
  gitContentOnly: false,
  derivedDemanded: (demand) => demand.dataRoutes || demand.dataValues || demand.workspace || demand.tsconfig || demand.tsResolve,
  variantOf: (file, routings) => dataRouteFor(file, routings.data),
  emptiness: (routed, { data }, projection) =>
    routingEmptiness(DATA_INSTANCE, routed, data, routed === 0 ? dataCredentialFileFindings(projection, data).length : 0),
  tablesOf: (rows) => {
    const { files, documents, nodes, conditions } = rows as ExtractedDataRows;
    return {
      dataFiles: files, dataDocuments: documents, dataNodes: nodes, dataConditions: conditions,
    } satisfies { readonly [Table in RowSetTableName & `data${string}`]: ExtractedRowsOf<Table> };
  },
};

/** The `ts` instance: TypeScript and JavaScript files, git content only. */
const TS_DESCRIPTOR: RowSetInstanceDescriptor = {
  instance: TS_INSTANCE,
  ...BUILT_IN_DIGESTS,
  parser: 'ts',
  tables: builtInTables(TS_INSTANCE),
  routesRelation: DERIVED_TABLES.tsRoutes.name,
  noRows: { code: 'TS_FILE_NO_ROWS', answering: 'Every ts__* relation and ts_imports', routeAway: 'route it away with resources.extractors.ts.exclude' },
  gitContentOnly: true,
  derivedDemanded: (demand) => demand.tsRoutes || demand.tsImports || demand.tsResolve,
  variantOf: (file, routings) => {
    const decision = tsRouteDecision(file, routings.ts);
    return 'variant' in decision ? decision.variant : undefined;
  },
  emptiness: (routed, { ts }, projection) =>
    routingEmptiness(TS_INSTANCE, routed, ts, routed === 0 ? tsCredentialFileFindings(projection, ts).length : 0),
  tablesOf: (rows) => {
    const { files, imports, importNames, exports } = rows as ExtractedTsRows;
    return {
      tsFiles: files, tsImports: imports, tsImportNames: importNames, tsExports: exports,
    } satisfies { readonly [Table in RowSetTableName & `ts${string}`]: ExtractedRowsOf<Table> };
  },
};

/** Every row-set instance a run stages, in registry order. */
export const ROW_SET_INSTANCES: readonly RowSetInstanceDescriptor[] = [DATA_DESCRIPTOR, TS_DESCRIPTOR];

/** Each built-in instance's descriptor. */
const BUILT_IN: Readonly<Record<RowSetInstanceId, RowSetInstanceDescriptor>> = { data: DATA_DESCRIPTOR, ts: TS_DESCRIPTOR };

/**
 * One built-in instance's descriptor.
 *
 * @param instance - The instance
 * @returns Its descriptor
 */
export function rowSetInstance(instance: RowSetInstanceId): RowSetInstanceDescriptor {
  return BUILT_IN[instance];
}

/**
 * Whether a demand stages one instance: a statement names one of its tables, a relation made from
 * its rows or a step over it.
 */
export function descriptorDemanded(demand: RowSetDemand, descriptor: RowSetInstanceDescriptor): boolean {
  return descriptor.tables.some(({ key }) => demand.tables.includes(key)) || descriptor.derivedDemanded(demand);
}

/**
 * The head table's key: what coverage is judged on.
 *
 * @param descriptor - An instance
 * @returns Its one head table's key
 * @throws TypeError When it declares other than one head: a defect of the descriptor
 */
export function headTableOf(descriptor: RowSetInstanceDescriptor): string {
  const [head, ...more] = descriptor.tables.filter((table) => table.head);
  if (head === undefined || more.length > 0) throw new TypeError(`The ${descriptor.instance} instance must declare exactly one head table.`);
  return head.key;
}

/**
 * One instance's row set of some bytes.
 *
 * @param descriptor - The instance
 * @param contentKey - The content key of the bytes
 * @param variant - The variant its routing named
 * @returns The id, under the instance's own digests
 * @throws TypeError When its parser has no such variant
 */
export function rowSetIdFor(descriptor: RowSetInstanceDescriptor, contentKey: ContentKey, variant: string): RowSetId {
  const own = Object.fromEntries(ROW_SET_INSTANCE_FIELDS.map((field) => [field, descriptor[field]])) as Pick<RowSetId, RowSetInstanceField>;
  return { ...rowSetIdOf(contentKey, descriptor.parser, variant), ...own };
}
