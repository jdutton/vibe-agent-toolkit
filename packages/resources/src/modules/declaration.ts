/** Checks what a module gave `defineMap` or `defineReduce`: a module may be plain JavaScript, and TypeScript lets some extra keys by. */

import { keyedRecord } from '@vibe-agent-toolkit/schema';
import { AdopterNameSchema, OneOfSchema, ParameterSpecsSchema, ReadColumnSchema } from '@vibe-agent-toolkit/schema/module-parameters';
import type { MapKind, ParameterSpecs, RowSpecs, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { z } from 'zod';

/** What the rows of every map carry beside its own columns. */
export const ADDED_COLUMNS: ReadonlySet<string> = new Set(['root', 'path', 'variant', 'seq']);
/** What the rows of every reduce carry beside its own columns. */
const ADDED_TO_REDUCE: ReadonlySet<string> = new Set(['root', 'seq']);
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
    oneOf: z.exactOptional(OneOfSchema),
  }).refine(({ max, oneOf }) => (max === undefined) !== (oneOf === undefined), 'Give text either `max` or `oneOf`'),
]);

/** The name of a map's table. */
export const TableNameSchema = AdopterNameSchema.refine((name) => name !== 'routes', 'VAT keeps the name `routes` for its own table of each map');

const holdsAny = (record: object): boolean => Object.keys(record).length > 0;

/** @param added - The columns VAT adds to each row, which no table may declare */
const tablesSchema = (added: ReadonlySet<string>) => keyedRecord(
  TableNameSchema,
  keyedRecord(AdopterNameSchema.refine((name) => !added.has(name), 'VAT adds a column of this name to the row'), ColumnSchema)
    .refine(holdsAny, 'Declare a column'),
).refine(holdsAny, 'Declare a table');

/** The kinds of input this version builds. */
const KINDS: Readonly<Record<MapKind, true>> = { json: true, jsonc: true, jsonl: true, yaml: true, ts: true, tsx: true, dts: true, js: true, markdown: true, raw: true };
export const MAP_KINDS: readonly string[] = Object.keys(KINDS);
/** The kinds a map lists. */
export type MapKinds = Readonly<Partial<Record<MapKind, true>>>;

const KindSchema = z.string().refine((kind) => Object.hasOwn(KINDS, kind), { error: ({ input }) => `This version of VAT builds only the kinds ${quoted(MAP_KINDS)}, not \`${String(input)}\`` });

/** What `defineMap` is given, but for `map`: also how a store keeps it. */
export const MapDeclarationSchema = z.strictObject({
  input: z.strictObject({ kinds: z.array(KindSchema).min(1, 'List a kind') }),
  tables: tablesSchema(ADDED_COLUMNS),
  parameters: ParameterSpecsSchema.default({}),
});

/** What `defineReduce` is given, but for `reduce`. The columns only read keep the names their SQL gives them. */
const ReduceDeclarationSchema = z.strictObject({
  input: z.strictObject({
    rows: keyedRecord(
      AdopterNameSchema,
      keyedRecord(z.string().refine((name) => name !== 'root', 'VAT runs a reduce once for each root and does not tell it which: leave `root` out here, and select it in the SQL'), ReadColumnSchema)
        .refine(holdsAny, 'Declare a column'),
    ).refine(holdsAny, 'Name a list of rows'),
  }),
  tables: tablesSchema(ADDED_TO_REDUCE),
  parameters: ParameterSpecsSchema.default({}),
});

/** What every module declares. */
export interface DeclaredByModule {
  readonly tables: TableSpecs;
  readonly parameters: ParameterSpecs;
}
/** What a map declares. */
export interface DeclaredByMap extends DeclaredByModule { readonly kinds: MapKinds }
/** What a reduce declares. */
interface DeclaredByReduce extends DeclaredByModule { readonly rows: RowSpecs }
export type ReadDeclaration<Declared extends DeclaredByModule> = { readonly ok: true; readonly declared: Declared } | { readonly ok: false; readonly problem: string };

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

function read<Given, Declared extends DeclaredByModule>(schema: z.ZodType<Given>, given: unknown, declaredIn: (given: Given) => Declared): ReadDeclaration<Declared> {
  const parsed = schema.safeParse(given);
  return parsed.success ? { ok: true, declared: declaredIn(parsed.data) } : { ok: false, problem: parsed.error.issues.map(sentenceOf).join('; ') };
}

/** @param given - What `defineMap` was given, but for `map` */
export const readMapDeclaration = (given: unknown): ReadDeclaration<DeclaredByMap> => read(MapDeclarationSchema, given, declaredBy);

/** @param given - What `defineReduce` was given, but for `reduce` */
export const readReduceDeclaration = (given: unknown): ReadDeclaration<DeclaredByReduce> => read(ReduceDeclarationSchema, given, ({ input, tables, parameters }) =>
  ({ rows: input.rows as RowSpecs, tables: tables as TableSpecs, parameters: parameters as ParameterSpecs }));

/** What a checked declaration says. */
export function declaredBy({ input, tables, parameters }: z.infer<typeof MapDeclarationSchema>): DeclaredByMap {
  // The schema holds text to one of `max` and `oneOf`, which its own type cannot say.
  return { kinds: Object.fromEntries(input.kinds.map((kind) => [kind, true])) as MapKinds, tables: tables as TableSpecs, parameters: parameters as ParameterSpecs };
}
