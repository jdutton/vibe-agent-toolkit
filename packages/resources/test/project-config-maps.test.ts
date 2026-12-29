import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';

import { parseConfigAllowingUnknownKeys } from '../src/config-issues.js';
import { queryableRelationNames } from '../src/projection/derived-table-registry.js';
import { ProjectConfigSchema } from '../src/schemas/project-config.js';

const MAP = { module: './tools/rule.ts', include: ['src/**'] };

/** What loading a config of these `resources` says: the refusal's words, or `warned` or `accepted`. */
function loading(resources: Record<string, unknown>): string {
  const warnings: string[] = [];
  try {
    parseConfigAllowingUnknownKeys(ProjectConfigSchema, { resources }, (message) => warnings.push(message));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return warnings.length === 0 ? 'accepted' : 'warned';
}

describe('resources.maps', () => {
  it('takes the five keys a map has', () => {
    const whole = { ...MAP, exclude: ['src/gen/**'], parameters: { words: ['a', 'b'], most: 3, loud: true, note: null }, allowEmpty: true };
    expect(loading({ maps: { raw_words: whole }, unmapped: ['vendor/**'] })).toBe('accepted');
  });

  it.each(['rows', 'exclud'])('refuses the run over the key `%s`, which no map has', (key) => {
    expect(loading({ maps: { raw_words: { ...MAP, [key]: ['x'] } } })).toContain(`resources.maps.raw_words: unrecognized key "${key}"`);
  });

  it('still only warns of an unknown key elsewhere', () => {
    expect(loading({ maps: { raw_words: MAP }, metadata: 1 })).toBe('warned');
  });

  it.each(['words', 'raw__words', 'vat_words', 'raw_', 'Raw_words'])('refuses the name `%s`', (name) => {
    expect(loading({ maps: { [name]: MAP } })).toContain(`resources.maps.${name}`);
  });

  it.each([
    ['an absolute module', { ...MAP, module: '/etc/rule.ts' }],
    ['a package', { ...MAP, module: '@scope/pkg/rule.ts' }],
    ['no include', { module: './rule.ts' }],
    ['an empty include', { ...MAP, include: [] }],
    ['allowEmpty: false', { ...MAP, allowEmpty: false }],
    ['a parameter that is an object', { ...MAP, parameters: { a: { b: 1 } } }],
  ])('refuses %s', (_what, map) => {
    expect(loading({ maps: { raw_words: map } })).toContain('resources.maps.raw_words');
  });

  it.each([
    ['include', (glob: string) => ({ maps: { raw_words: { ...MAP, include: ['src/**', glob] } } })],
    ['exclude', (glob: string) => ({ maps: { raw_words: { ...MAP, exclude: [glob] } } })],
    ['unmapped', (glob: string) => ({ maps: { raw_words: MAP }, unmapped: [glob] })],
  ])('refuses in `%s` a glob that means every other file, and keeps one that only holds a `!`', (key, resources) => {
    const negations = ['!src/a.txt', './!src/a.txt', '!', '!./a', '!(?:a)b'];
    const plain = ['!(a|b)', '!(a|b)/c', './!(a)', 'a/!(b)', 'a/!b', '[!a]b', String.raw`\!a`];
    // What the matcher itself takes for a negation.
    expect([...negations, ...plain].filter((glob) => picomatch(glob, { dot: true })('some/other'))).toEqual(negations);
    for (const glob of negations) {
      const said = loading(resources(glob));
      expect(said).toContain(key);
      expect(said).toMatch(/matches every file but the ones it names.*`exclude`/su);
    }
    expect(plain.map((glob) => loading(resources(glob)))).toEqual(plain.map(() => 'accepted'));
  });

  it('can share no name with a built-in, whose names are one word', () => {
    const owners = new Set(queryableRelationNames().filter((name) => name.includes('__')).map((name) => name.split('__')[0] ?? ''));
    expect(owners.size).toBeGreaterThan(1);
    expect([...owners].filter((owner) => owner.includes('_'))).toEqual([]);
  });
});
