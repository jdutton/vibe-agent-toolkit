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

describe('resources.reduces', () => {
  const REDUCE = { module: './tools/loops.ts', rows: { needs: 'SELECT path FROM git_content' } };
  /** A reduce whose one statement reads these tables. */
  const reading = (...tables: string[]): object => ({ ...REDUCE, rows: { needs: `SELECT 1 AS one FROM ${tables.join(', ')}` } });

  it('takes the three keys a reduce has, beside maps', () => {
    expect(loading({ maps: { raw_words: MAP }, reduces: { service_loops: { ...REDUCE, parameters: { client: 'a', kinds: ['b'] } } } })).toBe('accepted');
  });

  it.each(['include', 'row', 'allowEmpty'])('refuses the run over the key `%s`, which no reduce has', (key) => {
    expect(loading({ reduces: { service_loops: { ...REDUCE, [key]: true } } })).toContain(`resources.reduces.service_loops: unrecognized key "${key}"`);
  });

  it.each([
    ['a name of one word', { loops: REDUCE }, 'resources.reduces.loops'],
    ['the search VAT ships', { service_loops: { ...REDUCE, module: 'vat:text-search' } }, 'VAT ships no reduce'],
    ['an absolute module', { service_loops: { ...REDUCE, module: '/etc/rule.ts' } }, 'resources.reduces.service_loops.module'],
    ['no statement', { service_loops: { ...REDUCE, rows: {} } }, 'resources.reduces.service_loops.rows'],
    ['a statement that is a list', { service_loops: { ...REDUCE, rows: { needs: ['SELECT 1'] } } }, 'resources.reduces.service_loops.rows.needs'],
    ['a parameter that is an object', { service_loops: { ...REDUCE, parameters: { a: { b: 1 } } } }, 'resources.reduces.service_loops.parameters.a'],
  ])('refuses %s', (_what, reduces, words) => {
    expect(loading({ reduces })).toContain(words);
  });

  it('refuses the name of a map, for their tables would be one another\'s', () => {
    expect(loading({ maps: { raw_words: MAP }, reduces: { raw_words: REDUCE } })).toContain('resources.reduces.raw_words: a map has this name');
  });

  it.each([
    ['itself', { loop_a: reading('loop_a__t') }, 'resources.reduces.loop_a: no reduce may read itself, directly or through others: `loop_a` reads `loop_a`'],
    ['one that reads it back, in any spelling', { loop_z: reading('loop_a__t'), loop_a: reading('git_content', '"LOOP_B__t"'), loop_b: reading('loop_c__t'), loop_c: reading('loop_a__t') }, 'resources.reduces.loop_a: no reduce may read itself, directly or through others: `loop_a` reads `loop_b` reads `loop_c` reads `loop_a`'],
  ])('refuses a reduce that reads %s, whatever reaches it', (_what, reduces, words) => {
    expect(loading({ reduces })).toContain(words);
  });

  it('takes two reduces that read one, and a name in a text', () => {
    expect(loading({ reduces: { top_a: reading('base_c__t', 'mid_b__t'), mid_b: reading('base_c__t'), base_c: { ...REDUCE, rows: { needs: "SELECT 'top_a__t' AS one" } } } })).toBe('accepted');
  });
});
