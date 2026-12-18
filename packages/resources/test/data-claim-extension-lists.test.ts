/**
 * Every place that lists the files a collection's `dataSchema` claims, or the extensions it reads,
 * spells the claim decider's own lists: the readable extensions (`DATA_VARIANT_BY_EXTENSION`) and
 * `.npmrc`, the one credentials file read by name. Every extension the list holds has a parser, so
 * no listing may still call one unread.
 * The code registry lives in the schema package, which cannot import these lists, and the guide and
 * code reference are prose, so each is held here: an extension added to the lists reds this file
 * until every listing names it.
 *
 * So is every listing of the extensions an `include` glob routes (`DATA_VARIANT_BY_EXTENSION`), every
 * "every data kind" list of the variants (`DataVariantSchema`), and every prose list of the data kinds
 * (`JSON, JSONC, ...`, `JSON/JSONC/...`) in the code registry, the config schema's descriptions, the
 * docs and the skills: each names JSON Lines.
 */

import { readFileSync } from 'node:fs';

import { CODE_REGISTRY } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { isClaimablePath } from '../src/projection/data-claims.js';
import { DATA_VARIANT_BY_EXTENSION } from '../src/projection/data-default-routes.js';
import { CollectionValidationSchema } from '../src/schemas/project-config.js';
import { DataVariantSchema } from '../src/schemas/projection-data.js';

const BY_EXTENSION = [...DATA_VARIANT_BY_EXTENSION.keys()];
/** The credentials file a claim reads by name: held to the decider below. */
const BY_NAME = '.npmrc';
const CLAIMABLE = [...BY_EXTENSION, BY_NAME];

/** `a, b or c`. */
const spoken = (items: readonly string[]): string => `${items.slice(0, -1).join(', ')} or ${items.at(-1) ?? ''}`;
const ticked = (items: readonly string[]): string[] => items.map((item) => `\`${item}\``);

const REPO = safePath.resolve(import.meta.dirname, '../../..');
const read = (path: string): string => readFileSync(safePath.join(REPO, path), 'utf8');
/** A text with every run of whitespace one space, so a listing wrapped across lines reads whole. */
const flat = (text: string): string => text.replaceAll(/\s+/gu, ' ');
/** What a listing said of an extension with no parser: no claimable extension is one now. */
const NO_PARSER = /no parser/iu;

describe('the claimable-file lists', () => {
  it('match what the claim decider claims', () => {
    expect(BY_EXTENSION.every((extension) => isClaimablePath(`config/a${extension}`))).toBe(true);
    expect(isClaimablePath(`config/${BY_NAME}`)).toBe(true);
    expect(isClaimablePath('config/a.toml')).toBe(false);
  });

  it('are spelled by the code registry', () => {
    expect(CODE_REGISTRY.DATA_SCHEMA_INERT.description).toContain(`match no ${spoken(CLAIMABLE)} file`);
    expect(flat(CODE_REGISTRY.DATA_SCHEMA_UNVALIDATED.description)).not.toMatch(NO_PARSER);
    expect(flat(CODE_REGISTRY.DATA_SCHEMA_UNVALIDATED.fix)).not.toMatch(NO_PARSER);
  });

  it('are spelled by the project-config dataSchema description', () => {
    const description = CollectionValidationSchema.shape.dataSchema.description ?? '';
    const variants = [...new Set(DATA_VARIANT_BY_EXTENSION.values())].map((variant) => variant.toUpperCase());
    expect(description).toContain(`each ${spoken(variants)} file`);
    expect(description).toContain(`A claimed ${spoken([BY_NAME, '.yarnrc.yml'])} file`);
    expect(flat(description)).not.toMatch(NO_PARSER);
  });

  it('are spelled by the validation-codes reference', () => {
    const doc = read('docs/validation-codes.md');
    expect(flat(doc)).not.toMatch(NO_PARSER);
    expect(doc).toContain(`match no ${spoken(ticked(CLAIMABLE))} file`);
  });

  it('are spelled by the collection-validation guide', () => {
    const guide = read('docs/guides/collection-validation.md');
    expect(guide).toContain(`a data extension (${ticked(BY_EXTENSION).join(', ')}) or is an \`${BY_NAME}\``);
    expect(guide).toContain(`(${ticked(CLAIMABLE).join(', ')})`);
    expect(guide).toContain(`(${BY_EXTENSION.join('/')}, plus ${BY_NAME}, which is reported unvalidated)`);
    expect(flat(guide)).not.toMatch(NO_PARSER);
  });

  it('are spelled by the knowledge-resources skill', () => {
    expect(flat(read('packages/vat-development-agents/resources/skills/vat-knowledge-resources.md'))).not.toMatch(NO_PARSER);
  });
});

/** Every extension list starting `.json`, `.jsonc` and ending ` file`, ticked or plain. */
const TICKED_LISTING = /`\.json`, `\.jsonc`[`.\w, ]*? file/gu;
const PLAIN_LISTING = /\.json, \.jsonc[.\w, ]*? file/gu;

/**
 * Assert `text` lists the include extensions at least once, and that every extension listing in it
 * is the include list or the claimable list: a listing an extension was not added to reds.
 */
function expectListings(text: string, listing: RegExp, spell: (items: readonly string[]) => string): void {
  const found = [...flat(text).matchAll(listing)].map(([match]) => match);
  const include = `${spell(BY_EXTENSION)} file`;
  expect(found).toContain(include);
  expect(found.filter((match) => match !== include && match !== `${spell(CLAIMABLE)} file`)).toStrictEqual([]);
}

/** `` `a`, `b` or `c` ``. */
const spokenTicked = (items: readonly string[]): string => spoken(ticked(items));

describe('the include-extension lists', () => {
  it('are spelled by the DATA_INCLUDE_GLOB_INERT registry entry', () => {
    expectListings(CODE_REGISTRY.DATA_INCLUDE_GLOB_INERT.description, PLAIN_LISTING, spoken);
  });

  it('are spelled by the validation-codes reference', () => {
    expectListings(read('docs/validation-codes.md'), TICKED_LISTING, spokenTicked);
  });

  it('are spelled by the generated project-config schema\'s data block', () => {
    expectListings(read('packages/resources/schemas/project-config.json'), TICKED_LISTING, spokenTicked);
  });

  it('are spelled by the fact-extractors architecture', () => {
    expectListings(read('docs/architecture/fact-extractors.md'), TICKED_LISTING, spokenTicked);
  });

  it('are spelled by the CLI resources reference, with the variant each reads as', () => {
    const doc = read('packages/cli/docs/resources.md');
    expectListings(doc, TICKED_LISTING, spokenTicked);
    const byVariant = new Map<string, string[]>();
    for (const [extension, variant] of DATA_VARIANT_BY_EXTENSION) byVariant.set(variant, [...(byVariant.get(variant) ?? []), extension]);
    const routedAs = [...byVariant].map(([variant, extensions]) => `${ticked(extensions).join(' and ')} as \`${variant}\``).join(', ');
    expect(flat(doc)).toContain(`(${routedAs}; any other extension is not routed)`);
  });
});

describe('the every-data-kind lists', () => {
  it.each([
    ['docs/architecture/fact-extractors.md', 1],
    ['docs/architecture/roadmap.md', 2],
  ])('are DataVariantSchema\'s variants in %s', (path, count) => {
    const lists = [...flat(read(path)).matchAll(/every data kind \(([^)]*)\)/gu)].map(([, list]) => list);
    expect(lists).toStrictEqual(Array.from({ length: count }, () => ticked(DataVariantSchema.options).join(', ')));
  });
});

/** A prose list of the data kinds: `JSON, JSONC` or `JSON/JSONC`, and the words after it up to the list's end. */
const KIND_LIST = /JSON(?:, |\/)JSONC\b[^;:()]*?(?:\bfiles?\b|\brows\b|\))/gu;
/** JSON Lines, by name or by its short name. */
const NAMES_JSON_LINES = /JSON Lines|JSONL\b/u;

describe('the prose data-kind lists', () => {
  // Every user-facing source that lists the data kinds in prose (the code registry lists none).
  it.each([
    'packages/resources/schemas/project-config.json',
    'docs/validation-codes.md',
    'docs/guides/collection-validation.md',
    'docs/architecture/resource-projection.md',
    'docs/architecture/roadmap.md',
    'packages/cli/docs/resources.md',
    'packages/vat-development-agents/resources/skills/vat-knowledge-resources.md',
    'packages/vat-development-agents/resources/skills/vat-adoption-and-configuration.md',
  ])('name JSON Lines in %s', (path) => {
    const lists = [...flat(read(path)).matchAll(KIND_LIST)].map(([list]) => list);
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.filter((list) => !NAMES_JSON_LINES.test(list))).toStrictEqual([]);
  });
});
