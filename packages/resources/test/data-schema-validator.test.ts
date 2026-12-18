/**
 * Validating reassembled data documents against a compiled schema: each Ajv error becomes a
 * structured error at the line of the node it is about. Expected wall time: under 1 s.
 */

import { describe, expect, it } from 'vitest';

import { lineOfError, validateDataDocuments } from '../src/data-schema-validator.js';
import { reassembleDocuments } from '../src/projection/data-reassembly.js';
import { PHRASED_KEYWORDS } from '../src/schema-error-message.js';
import { compileSchema } from '../src/schema-loader.js';
import type { DataVariant } from '../src/schemas/projection-data.js';

import { rowsOf } from './helpers/data-rows.js';

/** The `{ doc, keyword, instancePath, line }` of each error `text` raises against `schema`. */
function errorsOf(text: string, schema: object, variant: DataVariant = 'json'): { doc: number; keyword: string; instancePath: string; line: number }[] {
  const compiled = compileSchema(schema, { mode: 'strict', strictSchema: false });
  return validateDataDocuments(reassembleDocuments(rowsOf(text, variant)), compiled).map(
    ({ doc, keyword, instancePath, line }) => ({ doc, keyword, instancePath, line }),
  );
}

const SPEC_NAME = '{\n  "spec": {\n    "name": 1\n  }\n}\n';

describe('validateDataDocuments', () => {
  it('anchors a type error at the member it is about', () => {
    const schema = { properties: { spec: { properties: { name: { type: 'string' } } } } };
    expect(errorsOf(SPEC_NAME, schema)).toEqual([{ doc: 0, keyword: 'type', instancePath: '/spec/name', line: 3 }]);
  });

  it('anchors a required error at the object missing the member', () => {
    const schema = { properties: { spec: { required: ['kind'] } } };
    expect(errorsOf(SPEC_NAME, schema)).toEqual([{ doc: 0, keyword: 'required', instancePath: '/spec', line: 2 }]);
  });

  it('anchors a root additionalProperties error at the extra member', () => {
    const text = '{\n  "a": 1,\n  "b": 2,\n  "extra": 3\n}\n';
    const schema = { type: 'object', properties: { a: {}, b: {} }, additionalProperties: false };
    expect(errorsOf(text, schema)).toEqual([{ doc: 0, keyword: 'additionalProperties', instancePath: '', line: 4 }]);
  });

  it('anchors enum, const and pattern errors at their member', () => {
    const text = '{\n  "e": "x",\n  "c": 2,\n  "p": "AB"\n}\n';
    const schema = { properties: { e: { enum: ['y'] }, c: { const: 1 }, p: { pattern: '^[a-z]+$' } } };
    expect(errorsOf(text, schema)).toEqual([
      { doc: 0, keyword: 'enum', instancePath: '/e', line: 2 },
      { doc: 0, keyword: 'const', instancePath: '/c', line: 3 },
      { doc: 0, keyword: 'pattern', instancePath: '/p', line: 4 },
    ]);
  });

  it('anchors minItems at the array and an items failure at the element', () => {
    const text = '{\n  "list": [\n    1,\n    "two"\n  ]\n}\n';
    const schema = { properties: { list: { minItems: 3, items: { type: 'number' } } } };
    expect(errorsOf(text, schema)).toEqual([
      { doc: 0, keyword: 'minItems', instancePath: '/list', line: 2 },
      { doc: 0, keyword: 'type', instancePath: '/list/1', line: 4 },
    ]);
  });

  it('reports a propertyNames failure twice, both at the offending key', () => {
    const text = '{\n  "good": 1,\n  "Bad": 2\n}\n';
    const compiled = compileSchema({ propertyNames: { pattern: '^[a-z]+$' } }, { mode: 'strict', strictSchema: false });
    const errors = validateDataDocuments(reassembleDocuments(rowsOf(text)), compiled);
    expect(errors.map(({ keyword, propertyName, params, line }) => ({ keyword, propertyName, line, named: params['propertyName'] }))).toEqual([
      { keyword: 'pattern', propertyName: 'Bad', line: 3, named: undefined },
      { keyword: 'propertyNames', propertyName: undefined, line: 3, named: 'Bad' },
    ]);
  });

  it('anchors an unevaluatedProperties error at the unevaluated member', () => {
    const text = '{\n  "a": 1,\n  "z": 2\n}\n';
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { a: {} },
      unevaluatedProperties: false,
    };
    expect(errorsOf(text, schema)).toEqual([{ doc: 0, keyword: 'unevaluatedProperties', instancePath: '', line: 3 }]);
  });

  it('anchors a root type error at line 1', () => {
    expect(errorsOf('[1]', { type: 'object' })).toEqual([{ doc: 0, keyword: 'type', instancePath: '', line: 1 }]);
  });

  it('escapes / and ~ in the instancePath and still finds each line', () => {
    const text = '{\n  "a/b": 1,\n  "~1": 2\n}\n';
    const schema = { properties: { 'a/b': { type: 'string' }, '~1': { type: 'string' } } };
    expect(errorsOf(text, schema)).toEqual([
      { doc: 0, keyword: 'type', instancePath: '/a~1b', line: 2 },
      { doc: 0, keyword: 'type', instancePath: '/~01', line: 3 },
    ]);
  });

  it('indexes each YAML document and anchors at its own lines', () => {
    const schema = { properties: { a: { type: 'number' } } };
    expect(errorsOf('a: 1\n---\na: x\n', schema, 'yaml')).toEqual([{ doc: 1, keyword: 'type', instancePath: '/a', line: 3 }]);
    expect(errorsOf('a: x\n---\na: 1\n', schema, 'yaml')).toEqual([{ doc: 0, keyword: 'type', instancePath: '/a', line: 1 }]);
    expect(errorsOf('a: 1\n---\n- 1\n', { type: 'object' }, 'yaml')).toEqual([{ doc: 1, keyword: 'type', instancePath: '', line: 3 }]);
  });

  it('validates an empty YAML file as one null document at line 1', () => {
    expect(errorsOf('', { type: 'object' }, 'yaml')).toEqual([{ doc: 0, keyword: 'type', instancePath: '', line: 1 }]);
  });

  it('returns no errors for a valid document', () => {
    expect(errorsOf(SPEC_NAME, { properties: { spec: { type: 'object' } } })).toEqual([]);
  });
});

describe('validateDataDocuments: every phrased keyword is placed at the node it is about', () => {
  /** One document whose members each fail one keyword's case below; the line numbers are its own. */
  const PLACED = '{\n  "obj": {\n    "a": 1,\n    "Extra": 2\n  },\n  "num": 5,\n  "str": "abc",\n  "list": [\n    1,\n    1\n  ]\n}\n';
  const OBJ = 2;
  const EXTRA = 4;
  const NUM = 6;
  const STR = 7;
  const LIST = 8;
  /** Each keyword's failing subschema, on one member, and the line its error is placed at. */
  const at = (member: string, schema: object, line: number) => ({ schema: { properties: { [member]: schema } }, line });
  /** A case under draft 2020-12, for the keywords draft-07 (the default) does not hold. */
  const at2020 = (member: string, schema: object, line: number) => ({ schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', properties: { [member]: schema } }, line });
  const CASES: Readonly<Record<string, { readonly schema: object; readonly line: number }>> = {
    additionalProperties: at('obj', { properties: { a: {} }, additionalProperties: false }, EXTRA),
    unevaluatedProperties: at2020('obj', { properties: { a: {} }, unevaluatedProperties: false }, EXTRA),
    minimum: at('num', { minimum: 10 }, NUM),
    maximum: at('num', { maximum: 1 }, NUM),
    exclusiveMinimum: at('num', { exclusiveMinimum: 5 }, NUM),
    exclusiveMaximum: at('num', { exclusiveMaximum: 5 }, NUM),
    multipleOf: at('num', { multipleOf: 2 }, NUM),
    minLength: at('str', { minLength: 9 }, STR),
    maxLength: at('str', { maxLength: 1 }, STR),
    minItems: at('list', { minItems: 9 }, LIST),
    maxItems: at('list', { maxItems: 1 }, LIST),
    minProperties: at('obj', { minProperties: 9 }, OBJ),
    maxProperties: at('obj', { maxProperties: 1 }, OBJ),
    uniqueItems: at('list', { uniqueItems: true }, LIST),
    const: at('num', { const: 1 }, NUM),
    format: at('str', { format: 'email' }, STR),
    // Placed at the object, never at the member that requires another: `params.property` names that
    // member, but the error is about the object missing the required one.
    dependentRequired: at2020('obj', { dependentRequired: { a: ['zz'] } }, OBJ),
    propertyNames: at('obj', { propertyNames: { pattern: '^[a-z]+$' } }, EXTRA),
    oneOf: at('num', { oneOf: [{ type: 'number' }, { minimum: 0 }] }, NUM),
    anyOf: at('num', { anyOf: [{ type: 'string' }] }, NUM),
    not: at('num', { not: { type: 'number' } }, NUM),
    if: at('num', { if: { minimum: 0 }, then: { maximum: 1 } }, NUM),
  };

  const byText = (left: string, right: string): number => left.localeCompare(right);

  /** The line of the first error of `keyword` the document raises against `schema`. */
  const lineOf = (keyword: string, schema: object): number | undefined => {
    const compiled = compileSchema(schema, { mode: 'strict', strictSchema: false });
    return validateDataDocuments(reassembleDocuments(rowsOf(PLACED)), compiled).find((error) => error.keyword === keyword)?.line;
  };

  it('has a case for exactly the keywords the message table phrases', () => {
    expect(Object.keys(CASES).sort(byText)).toEqual([...PHRASED_KEYWORDS].sort(byText));
  });

  it.each(Object.entries(CASES))('%s', (keyword, { schema, line }) => {
    expect(lineOf(keyword, schema)).toBe(line);
  });

  it('places draft-07 dependencies at the object, as dependentRequired', () => {
    expect(lineOf('dependencies', at('obj', { dependencies: { a: ['zz'] } }, OBJ).schema)).toBe(OBJ);
  });
});

describe('validateDataDocuments: a stored error holds no value from the file', () => {
  /** Every value below is distinctive, so a copy of any one of them in an error shows. */
  const FILE_VALUES = ['zz-name-value', 'zz-enum-value', 'zz-const-value', 'zz-pattern-value', 'zz-extra-value', 'zz-item-value'];
  const text = `{\n  "name": 41,\n  "e": "${FILE_VALUES[1] as string}",\n  "c": "${FILE_VALUES[2] as string}",\n  "p": "${FILE_VALUES[3] as string}",\n  "extra": "${FILE_VALUES[4] as string}",\n  "list": ["${FILE_VALUES[5] as string}", "${FILE_VALUES[5] as string}"],\n  "n": "${FILE_VALUES[0] as string}"\n}\n`;
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      e: { enum: ['one'] },
      c: { const: 'two' },
      p: { pattern: '^[0-9]+$' },
      list: { uniqueItems: true },
      n: { maxLength: 3 },
    },
    additionalProperties: false,
  };

  it('keeps exactly the structural fields, keys and schema values, and no file value', () => {
    const errors = validateDataDocuments(reassembleDocuments(rowsOf(text)), compileSchema(schema, { mode: 'strict', strictSchema: false }));
    expect(errors).toStrictEqual([
      { doc: 0, keyword: 'additionalProperties', instancePath: '', params: { additionalProperty: 'extra' }, line: 6 },
      { doc: 0, keyword: 'type', instancePath: '/name', params: { type: 'string' }, line: 2 },
      { doc: 0, keyword: 'enum', instancePath: '/e', params: { allowedValues: ['one'] }, line: 3 },
      { doc: 0, keyword: 'const', instancePath: '/c', params: { allowedValue: 'two' }, line: 4 },
      { doc: 0, keyword: 'pattern', instancePath: '/p', params: { pattern: '^[0-9]+$' }, line: 5 },
      { doc: 0, keyword: 'uniqueItems', instancePath: '/list', params: { i: 1, j: 0 }, line: 7 },
      { doc: 0, keyword: 'maxLength', instancePath: '/n', params: { limit: 3 }, line: 8 },
    ]);
    const serialized = JSON.stringify(errors);
    expect(FILE_VALUES.filter((value) => serialized.includes(value))).toEqual([]);
  });

  it('keeps only the params the message renders: none for a keyword it has no phrase for', () => {
    const keyed = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { obj: { dependentRequired: { a: ['zz'] } }, list: { contains: { const: 'zz-absent' } } },
    };
    const errors = validateDataDocuments(
      reassembleDocuments(rowsOf('{\n  "obj": {\n    "a": 1\n  },\n  "list": [\n    "zz-item-value"\n  ]\n}\n')),
      compileSchema(keyed, { mode: 'strict', strictSchema: false }),
    );
    // Ajv's own params add `depsCount` and `deps` to dependentRequired, and `minContains` to contains.
    expect(errors.map(({ keyword, params }) => ({ keyword, params }))).toStrictEqual([
      { keyword: 'dependentRequired', params: { property: 'a', missingProperty: 'zz' } },
      { keyword: 'const', params: { allowedValue: 'zz-absent' } },
      { keyword: 'contains', params: {} },
    ]);
  });
});

describe('lineOfError', () => {
  it('falls back to the nearest ancestor present', () => {
    const document = { doc: 0, value: {}, lines: new Map([['', 1], ['/a', 2]]) };
    expect(lineOfError(document, { instancePath: '/a/b/c', keyword: 'type' })).toBe(2);
  });
});
