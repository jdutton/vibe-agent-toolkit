/** The `yaml` library prints a warning with the line it is about, so what reads a file through VAT's entry to it prints none. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Composer, parse, parseDocument, Parser } from '../../src/yaml/library.js';

/** One it warns of as it reads, and one as it makes the value. */
const WARNED = { 'a tag nobody knows': 'kind: !made-up text', 'a key that is a list': '? [a, b]\n: text' };

const READERS = {
  'parse': (text: string): unknown => parse(text),
  'parseDocument': (text: string): unknown => parseDocument(text).toJS(),
  'parseDocument told to warn': (text: string): unknown => parseDocument(text, { logLevel: 'warn' }).toJS(),
  'Composer': (text: string): unknown => [...new Composer().compose(new Parser().parse(text))].map((document) => document.toJS() as unknown),
};

describe('a warning of the yaml library', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(Object.entries(READERS).flatMap(([name, read]) => Object.entries(WARNED).map(([what, text]) => [name, what, read, text] as const)))('is not printed by %s: %s', (_name, _what, read, text) => {
    const printed = vi.spyOn(process, 'emitWarning').mockReturnValue();
    expect(JSON.stringify(read(text))).toContain('text');
    expect(printed).not.toHaveBeenCalled();
  });

  it('is kept on its document, and an error is thrown', () => {
    expect(parseDocument(WARNED['a tag nobody knows']).warnings).toHaveLength(1);
    expect(() => parse('a: [')).toThrow('Flow sequence');
  });
});
