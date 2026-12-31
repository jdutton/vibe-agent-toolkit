import { describe, expect, it } from 'vitest';

import { compileConfigPattern } from '../src/config-pattern.js';

describe('a pattern from config', () => {
  it('is compiled with its flags', () => {
    expect(compileConfigPattern(String.raw`a\.b`, 'i')).toStrictEqual(/a\.b/i);
  });

  it.each([['(', ''], ['a', 'q']])('is the engine\'s own error, not thrown, when it makes no expression: %s with "%s"', (source, flags) => {
    expect(compileConfigPattern(source, flags)).toBeInstanceOf(SyntaxError);
  });
});
