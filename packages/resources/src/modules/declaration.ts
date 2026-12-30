/** Checks what a module gave `defineMap`: a module may be plain JavaScript, and TypeScript lets some extra keys by. */

import { keyedRecord } from '@vibe-agent-toolkit/schema';
import { AdopterNameSchema, ParameterSpecsSchema } from '@vibe-agent-toolkit/schema/module-parameters';
import type { MapKind, ParameterSpecs, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { z } from 'zod';

/** What the rows of every map carry beside its own columns. */
export const ADDED_COLUMNS: ReadonlySet<string> = new Set(['root', 'path', 'variant', 'seq']);
const TEXT_MAX = 1024;

const quoted = (values: readonly unknown[]): string => values.map((value) => `\`${String(value)}\``).join(', ');

const nullable = z.exactOptional(z.literal(true));
const wholeMax = `Use a whole number from 1 to ${String(TEXT_MAX)}`;
const ColumnSchema = z.discriminatedUnion('type', [
  z.strictObject({ nullable, type: z.enum(['integer', 'real', 'boolean']) }),
  z.strictObject({
    nullable,
    type: z.literal('text'),
    max: z.exactOptional(z.int({ error: wholeMax }).min(1, wholeMax).max(TEXT_MAX, wholeMax)),
    oneOf: z.exactOptional(z.array(z.string().refine((text) => !text.includes('\0') && text.isWellFormed(), 'SQLite would change a text with a NUL or half of a surrogate pair')).min(1, 'List a text')),
  }).refine(({ max, oneOf }) => (max === undefined) !== (oneOf === undefined), 'Give text either `max` or `oneOf`'),
]);

/** The name of a map's table. */
export const TableNameSchema = AdopterNameSchema.refine((name) => name !== 'routes', 'VAT keeps the name `routes` for its own table of each map');

const TablesSchema = keyedRecord(
  TableNameSchema,
  keyedRecord(AdopterNameSchema.refine((name) => !ADDED_COLUMNS.has(name), 'VAT adds a column of this name to the row'), ColumnSchema)
    .refine((columns) => Object.keys(columns).length > 0, 'Declare a column'),
).refine((tables) => Object.keys(tables).length > 0, 'Declare a table');

/** The kinds of input this version builds. */
const KINDS: Readonly<Record<MapKind, true>> = { json: true, jsonc: true, jsonl: true, yaml: true, ts: true, tsx: true, dts: true, js: true, raw: true };
export const MAP_KINDS: readonly string[] = Object.keys(KINDS);
/** The kinds a map lists. */
export type MapKinds = Readonly<Partial<Record<MapKind, true>>>;

const KindSchema = z.string().refine((kind) => Object.hasOwn(KINDS, kind), { error: ({ input }) => `This version of VAT builds only the kinds ${quoted(MAP_KINDS)}, not \`${String(input)}\`` });

/** What `defineMap` is given, but for `map`: also how a store keeps it. */
export const MapDeclarationSchema = z.strictObject({
  input: z.strictObject({ kinds: z.array(KindSchema).min(1, 'List a kind') }),
  tables: TablesSchema,
  parameters: ParameterSpecsSchema.default({}),
});

/** What a map declares. */
export interface DeclaredByMap {
  readonly kinds: MapKinds;
  readonly tables: TableSpecs;
  readonly parameters: ParameterSpecs;
}
type MapDeclaration = { readonly ok: true } & DeclaredByMap | { readonly ok: false; readonly problem: string };

const COLUMN_TYPES = ['integer', 'real', 'boolean', 'text'];

/** What to do about an issue. It names keys and allowed values, all of the declaration's own. */
function remedyOf(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') return `This version of VAT does not know the key ${quoted(issue.keys)}`;
  if (issue.code === 'invalid_type' && issue.expected !== 'int') return `Give ${/^[aeiou]/.test(issue.expected) ? 'an' : 'a'} ${issue.expected}`;
  if (issue.code === 'invalid_value') return issue.values.length === 1 ? `Use ${quoted(issue.values)}` : `Use one of ${quoted(issue.values)}`;
  // Only a parameter may be a list, and only at its own level: `parameters.<name>.type`.
  if (issue.code === 'invalid_union') return `Use one of ${quoted(issue.path[0] === 'parameters' && issue.path.length === 3 ? [...COLUMN_TYPES, 'list'] : COLUMN_TYPES)}`;
  return issue.message;
}

function sentenceOf(issue: z.core.$ZodIssue): string {
  const place = issue.path.map((key) => (typeof key === 'number' ? `[${String(key)}]` : `.${String(key)}`)).join('').slice(1);
  return place === '' ? remedyOf(issue) : `\`${place}\`: ${remedyOf(issue)}`;
}

/** @param declared - What `defineMap` was given, but for `map` */
export function readMapDeclaration(declared: unknown): MapDeclaration {
  const read = MapDeclarationSchema.safeParse(declared);
  if (!read.success) return { ok: false, problem: read.error.issues.map(sentenceOf).join('; ') };
  return { ok: true, ...declaredBy(read.data) };
}

/** What a checked declaration says. */
export function declaredBy({ input, tables, parameters }: z.infer<typeof MapDeclarationSchema>): DeclaredByMap {
  // The schema holds text to one of `max` and `oneOf`, which its own type cannot say.
  return { kinds: Object.fromEntries(input.kinds.map((kind) => [kind, true])) as MapKinds, tables: tables as TableSpecs, parameters: parameters as ParameterSpecs };
}
