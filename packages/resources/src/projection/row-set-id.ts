/**
 * The identity of one row set: the content key of its bytes, the instance that read them, the
 * variant it read them as, and digests of what the instance was when it read them (its parameters,
 * its code with everything it imports, its tables, the runtime it ran on, the maps below it). The
 * store holds these fields as columns; there is no hash of them all. The instance's own
 * ({@link ROW_SET_INSTANCE_FIELDS}) are held once for the instance (`row_set_instances`), and the
 * ledger (`row_set_keys`) names that row by its number. A number is the store's own and no part of
 * the identity.
 *
 * {@link ROW_SET_ID_FIELDS} is the one list of the fields: the text, the order, both tables' unique
 * keys and every statement that matches a row set read it, so none of them can leave a field out.
 *
 * A row says less than an id: it holds `blob` and `variant` and nothing else of it. So no reader
 * rebuilds an id from a row; rows travel beside the id they belong to.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';

import { orderContentKeys, type ContentKey } from '../content-key.js';
import { DataVariantSchema, type DataVariant } from '../schemas/projection-data.js';
import { TsVariantSchema, type TsVariant } from '../schemas/projection-ts.js';

/** Each built-in row-set instance, and the variants it reads bytes as. */
export interface RowSetVariants {
  readonly data: DataVariant;
  readonly ts: TsVariant;
}

/** A built-in row-set instance. */
export type RowSetInstanceId = keyof RowSetVariants;

/**
 * What an instance was when it read a row set, beyond its name. All are required: an identity without
 * one would answer for rows that other code, parameters, tables, runtime or lower maps made.
 */
export interface RowSetDigests {
  /** Of the parameters the instance ran under. */
  readonly parametersDigest: string;
  /** Of its code, everything it imports included. */
  readonly codeDigest: string;
  /** Of the declaration of its tables. */
  readonly tablesDigest: string;
  /** Of the runtime it ran on: Node, V8, Unicode, ICU, platform, architecture and SQLite. */
  readonly runtimeDigest: string;
  /** Of the identities of the maps whose rows it reads. */
  readonly mapsBelowDigest: string;
}

/**
 * The digests of a built-in instance: empty. Its code is the VAT version's, which names the store's
 * directory; its tables are in the store's shape digest; it takes no parameter that changes a row and
 * reads no map's rows; and it names no runtime, so a Node upgrade misses none of its row sets.
 */
export const BUILT_IN_DIGESTS: RowSetDigests = Object.freeze({
  parametersDigest: '', codeDigest: '', tablesDigest: '', runtimeDigest: '', mapsBelowDigest: '',
});

/** One row set's identity. */
export interface RowSetId extends RowSetDigests {
  /** The content key of the bytes, as the population keyed them. */
  readonly contentKey: ContentKey;
  /** The instance whose tables hold the row set. */
  readonly instance: string;
  /** How the instance read the bytes. */
  readonly variant: string;
}

/** One row set's identity under one built-in instance: the instance's own variants only. */
export interface RowSetIdOf<Instance extends RowSetInstanceId> extends RowSetId {
  readonly instance: Instance;
  readonly variant: RowSetVariants[Instance];
}

/** The fields that are the instance's, alike for every file it reads. */
export const ROW_SET_INSTANCE_FIELDS = [
  'instance', 'parametersDigest', 'codeDigest', 'tablesDigest', 'runtimeDigest', 'mapsBelowDigest',
] as const satisfies readonly (keyof RowSetId)[];

/** One of {@link ROW_SET_INSTANCE_FIELDS}. */
export type RowSetInstanceField = (typeof ROW_SET_INSTANCE_FIELDS)[number];

/** An instance as the ledger tells it from every other. */
export type RowSetInstanceFields = Pick<RowSetId, RowSetInstanceField>;

/** Every field of an identity, in its order: the file's bytes, the instance's fields, how it read them. */
export const ROW_SET_ID_FIELDS = ['contentKey', ...ROW_SET_INSTANCE_FIELDS, 'variant'] as const satisfies readonly (keyof RowSetId)[];

/** Every field but the content key, which has an order of its own. */
const [, ...FIELDS_AFTER_CONTENT_KEY] = ROW_SET_ID_FIELDS;

/** Fails to compile when {@link RowSetId} has a field {@link ROW_SET_ID_FIELDS} leaves out. */
type EveryField = Exclude<keyof RowSetId, (typeof ROW_SET_ID_FIELDS)[number]> extends never ? RowSetId : never;

/** Each built-in instance's variants, as the schemas declare them. */
const VARIANTS_OF: { readonly [Instance in RowSetInstanceId]: ReadonlySet<string> } = {
  data: new Set(DataVariantSchema.options),
  ts: new Set(TsVariantSchema.options),
};

/**
 * A built-in instance's row set, its `variant` checked against the instance's own.
 *
 * @param contentKey - The content key of the bytes
 * @param instance - The built-in instance
 * @param variant - The variant, as a route or a config names it
 * @returns The id
 * @throws TypeError When `variant` is not one of the instance's variants
 */
export function rowSetIdOf<Instance extends RowSetInstanceId>(contentKey: ContentKey, instance: Instance, variant: unknown): RowSetIdOf<Instance> {
  if (typeof variant !== 'string' || !VARIANTS_OF[instance].has(variant)) {
    throw new TypeError(`A "${instance}" row set has no variant ${String(variant)}`);
  }
  return { contentKey, instance, variant: variant as RowSetVariants[Instance], ...BUILT_IN_DIGESTS };
}

/** A {@link RowSetId} as text, from {@link rowSetIdText} only: equal exactly when the ids are. */
export type RowSetIdText = string & { readonly __brand: 'RowSetIdText' };

/**
 * One row set's identity as text, for a `Set` or `Map` key. NUL-separated: no field holds a NUL.
 * Nothing parses it back: a caller holding one keeps the {@link RowSetId} beside it.
 *
 * @param id - The row set
 * @returns Its text; two ids give the same text exactly when every field is equal
 */
export function rowSetIdText(id: EveryField): RowSetIdText {
  return ROW_SET_ID_FIELDS.map((field) => String(id[field])).join('\0') as RowSetIdText;
}

/**
 * The one order over row-set ids: content key (by `orderContentKeys`), then every other field in
 * {@link ROW_SET_ID_FIELDS} order.
 *
 * @param a - An id
 * @param b - Another id
 * @returns Negative, zero or positive, as `Array.prototype.sort` takes
 */
export function compareRowSetIds(a: RowSetId, b: RowSetId): number {
  let order = orderContentKeys(a.contentKey, b.contentKey);
  for (const field of FIELDS_AFTER_CONTENT_KEY) order ||= compareCodeUnits(a[field], b[field]);
  return order;
}
