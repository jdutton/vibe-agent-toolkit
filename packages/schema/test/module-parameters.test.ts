import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';

import { AdopterNameSchema, ParameterSpecsSchema, readParameters } from '../src/module-parameters.js';
import type { ColumnSpec, ParameterSpec, ParameterSpecs } from '../src/module-types.js';

const SPECS = {
  client: { type: 'text' },
  limit: { type: 'integer' },
  share: { type: 'real', nullable: true },
  strict: { type: 'boolean', nullable: true },
  form: { type: 'text', oneOf: ['wide', 'narrow'], nullable: true },
  scopes: { type: 'list', of: { type: 'text' }, nullable: true },
} as const satisfies ParameterSpecs;

const GIVEN = { client: 'packages/api', limit: 3 };

/** What is wrong with `given`, or '' when nothing is. */
function problemOf(given: Readonly<Record<string, unknown>>, specs: ParameterSpecs = SPECS): string {
  const read = readParameters(specs, given);
  return read.ok ? '' : read.problem;
}

describe('readParameters', () => {
  it('names one unknown, one missing and one misfit parameter in one problem', () => {
    expect(problemOf({ clinet: 'packages/api', limit: 'three' })).toBe(
      '`clinet` is not declared; `client` is missing: it must be text; `limit` must be an integer',
    );
  });

  it('gives every declared parameter in the order declared, null for a nullable one left out or null', () => {
    const read = readParameters(SPECS, { scopes: ['@example/'], limit: 3, share: null, client: 'packages/api' });

    expect(read).toStrictEqual({
      ok: true,
      parameters: { client: 'packages/api', limit: 3, share: null, strict: null, form: null, scopes: ['@example/'] },
    });
    expect(Object.keys(read.ok ? read.parameters : {})).toStrictEqual(Object.keys(SPECS));
  });

  it('takes null for a nullable list, and null when a nullable name every object inherits is left out', () => {
    expect(readParameters(SPECS, { ...GIVEN, scopes: null })).toMatchObject({ ok: true, parameters: { scopes: null } });
    expect(readParameters({ constructor: { type: 'text', nullable: true } as const }, {})).toStrictEqual({ ok: true, parameters: { constructor: null } });
  });

  it.each([
    ['limit', 1.5, 'an integer'],
    ['limit', 2 ** 53, 'an integer'],
    ['limit', null, 'an integer'],
    ['share', Number.POSITIVE_INFINITY, 'a finite number, or null'],
    ['strict', 1, 'true or false, or null'],
    ['client', ['a'], 'text'],
    ['form', 'tall', 'one of the texts its module lists, or null'],
    ['scopes', '@example/', 'a list, or null'],
  ])('refuses %s given %j', (name, value, expected) => {
    expect(problemOf({ ...GIVEN, [name]: value })).toBe(`\`${name}\` must be ${expected}`);
  });

  it('names each misfit item of a list by its place', () => {
    expect(problemOf({ ...GIVEN, scopes: ['a', 1, 'b', null] })).toBe('`scopes[1]` must be text; `scopes[3]` must be text');
  });

  it('never quotes a value', () => {
    const planted = 'made-up-token';
    expect(problemOf({ client: { planted }, limit: planted, form: planted, scopes: [[planted]] })).not.toContain(planted);
  });

  it('ignores the `max` of a text parameter', () => {
    const name: ColumnSpec = { type: 'text', max: 2 };
    expect(problemOf({ name: 'longer' }, { name })).toBe('');
  });

  it('takes a name every object inherits for unknown, or missing, like any other', () => {
    expect(problemOf({ ...GIVEN, constructor: 'x' })).toBe('`constructor` is not declared');
    expect(problemOf({}, { constructor: { type: 'text' } as const })).toBe('`constructor` is missing: it must be text');
  });
});

describe('AdopterNameSchema', () => {
  it.each(['client', 'api_client2', 'a_b_c', 'vat', 'vatican', 'private_vat_rate'])('accepts %s', (name) => {
    expect(AdopterNameSchema.safeParse(name).success).toBe(true);
  });

  it.each(['', 'apiClient', '_client', '2nd', 'api__client', 'client_', 'api-client', 'client\n', 'vat_', 'vat_client'])('refuses %j', (name) => {
    expect(AdopterNameSchema.safeParse(name).success).toBe(false);
  });

  it.each([
    ['apiClient', 'Use only lower-case letters, digits and `_`, starting with a letter'],
    ['api__client', 'Use a single `_`: two together separate a module from its table in SQL'],
    ['client_', 'End the name in a letter or a digit, not `_`'],
    ['vat_client', 'Do not start the name with `vat_`: VAT keeps that for its own'],
  ])('says what is wrong with %s, and nothing else', (name, message) => {
    expect(AdopterNameSchema.safeParse(name).error?.issues.map((issue) => issue.message)).toStrictEqual([message]);
  });
});

/** One form of a declaration as a flat object, so two spellings of it compare as one type. */
type Flat<T> = { readonly [K in keyof T]: T[K] };
type Declared = z.output<typeof ParameterSpecsSchema>[string];
type Text<T> = Flat<Extract<T, { readonly type: 'text' }>>;
type List<T> = Extract<T, { readonly type: 'list' }>;
/** Whatever is neither text nor a list, so a form only one side has shows here. */
type Rest<T> = Flat<Exclude<T, { readonly type: 'text' | 'list' }>>;

describe('ParameterSpecsSchema', () => {
  // Checked by the compiler: equal types have the same keys, optional ones included, and the same values.
  it('has the keys and values of `ParameterSpec`, form by form, but for the `max` it ignores on text', () => {
    expectTypeOf<Rest<Declared>>().toEqualTypeOf<Rest<ParameterSpec>>();
    expectTypeOf<Flat<Omit<Text<Declared>, 'max'>>>().toEqualTypeOf<Text<ParameterSpec>>();
    expectTypeOf<Flat<Omit<List<Declared>, 'of'>>>().toEqualTypeOf<Flat<Omit<List<ParameterSpec>, 'of'>>>();
    expectTypeOf<Rest<List<Declared>['of']>>().toEqualTypeOf<Rest<List<ParameterSpec>['of']>>();
    expectTypeOf<List<Declared>['of']['type']>().toEqualTypeOf<List<ParameterSpec>['of']['type']>();
    expectTypeOf<Flat<Omit<Text<List<Declared>['of']>, 'max'>>>().toEqualTypeOf<Text<List<ParameterSpec>['of']>>();
  });

  const pathsRefused = (specs: unknown): string[] =>
    (ParameterSpecsSchema.safeParse(specs).error?.issues ?? []).map((issue) => issue.path.join('.'));

  it('accepts every form the types have', () => {
    expect(ParameterSpecsSchema.parse(SPECS)).toStrictEqual(SPECS);
    expect(pathsRefused({ api_client2: { type: 'text', max: 5 } })).toStrictEqual([]);
  });

  it.each([
    ['an unknown type', { a: { type: 'interger' } }, 'a.type'],
    ['a key no type has', { a: { type: 'integer', max: 5 } }, 'a'],
    ['a list of texts that is one text', { a: { type: 'text', oneOf: 'x' } }, 'a.oneOf'],
    ['a list of no texts', { a: { type: 'text', oneOf: [] } }, 'a.oneOf'],
    ['a listed text with a NUL', { a: { type: 'text', oneOf: ['x', 'a\0'] } }, 'a.oneOf.1'],
    ['a longest text below 1', { a: { type: 'list', of: { type: 'text', max: -1 } } }, 'a.of.max'],
    ['a longest text that is text', { a: { type: 'text', max: '5' } }, 'a.max'],
    ['a name that starts with a digit', { '2nd': { type: 'text' } }, '2nd'],
    ['nullable: false', { a: { type: 'text', nullable: false } }, 'a.nullable'],
    ['a list of lists', { a: { type: 'list', of: { type: 'list', of: { type: 'text' } } } }, 'a.of.type'],
    ['a list of nothing', { a: { type: 'list' } }, 'a.of'],
    ['a capital in a name', { apiClient: { type: 'text' } }, 'apiClient'],
    ["VAT's own prefix on a name", { vat_client: { type: 'text' } }, 'vat_client'],
  ])('refuses %s, at its place', (_what, specs, path) => {
    expect(pathsRefused(specs)).toStrictEqual([path]);
  });
});
