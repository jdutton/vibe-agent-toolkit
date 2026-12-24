/** The one way a key is told from other text and taken out of an answer, whoever asks. */

import { describe, expect, it } from 'vitest';

import { isKeyText, withoutKey } from '../src/api-key.js';

const KEY = 'made-up/key+1';

describe('isKeyText', () => {
  it.each(['sk-ant-api03_a.b~c', 'a/b+c==', '0'])('%s can be a key', (text) => {
    expect(isKeyText(text)).toBe(true);
  });
  it.each(['', ' ', 'a b', 'a\nb', 'a"b', 'a\u2019b'])('%j cannot', (text) => {
    expect(isKeyText(text)).toBe(false);
  });
});

describe('withoutKey', () => {
  it.each([
    ['as it is', `bad key ${KEY}, ${KEY}`, 'bad key (the API key), (the API key)'],
    ['as JSON may write it', String.raw`{"a":"made\u002Dup\/key\u002b1"}`, '{"a":"(the API key)"}'],
    ['inside a string of JSON', JSON.stringify(String.raw`{"a":"made\u002dup\/key+1"}`), String.raw`"{\"a\":\"(the API key)\"}"`],
  ])('takes the key out, written %s', (_how, text, expected) => {
    expect(withoutKey(text, KEY)).toBe(expected);
  });

  it.each([[String.raw`{"detail":"\u0022\/\u002d"}`, KEY], [`bad key ${KEY}`, undefined]])('answers text that holds no key to hide as it was: %s', (text, key) => {
    expect(withoutKey(text, key)).toBe(text);
  });
});
