/**
 * One parse of one file, read by every consumer of it: the seam between a row-set job and the
 * instances whose rows it makes.
 *
 * A job names a file's bytes, how they are parsed and its consumers. The parse is made on the first
 * consumer's ask and handed to the rest ({@link once}), so two instances that read one file one way
 * cost one parse. The parse is shared, so a consumer reads it and never writes to it.
 *
 * No parser is imported here: each extractor (`data-extractor.ts`, `ts-extractor.ts`) says what its
 * parse is.
 */

import type { RowSetExtraction } from './data-extractor.js';

/** What one consumer of a job answers: its rows by its own field names, a defect, or the output cap breached. */
export type ConsumerExtraction = RowSetExtraction<object, string>;

/** The consumers of one kind of parse, by the name a job asks for them by. */
export type RowSetConsumers<Parse> = Readonly<Record<string, (parse: Parse) => ConsumerExtraction>>;

/**
 * Run a job's consumers over its one parse.
 *
 * @param names - The consumers the job names, each once
 * @param consumers - Every consumer of this kind of parse
 * @param parse - The file's parse
 * @returns Each named consumer's answer, in `names` order
 * @throws TypeError When a name is no consumer's: a defect of the caller, never an empty answer
 */
export function consumed<Parse>(names: readonly string[], consumers: RowSetConsumers<Parse>, parse: Parse): readonly ConsumerExtraction[] {
  return names.map((name) => {
    const consumer = Object.hasOwn(consumers, name) ? consumers[name] : undefined;
    if (consumer === undefined) throw new TypeError(`A row-set job names the consumer "${name}", and this parse has none of that name.`);
    return consumer(parse);
  });
}

/**
 * A value made on the first ask and held for every later one.
 *
 * @param make - Makes it
 * @returns The value's one reader
 */
export function once<Value>(make: () => Value): () => Value {
  let held: { readonly value: Value } | undefined;
  return () => {
    held ??= { value: make() };
    return held.value;
  };
}
