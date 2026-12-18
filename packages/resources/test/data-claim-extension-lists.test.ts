/**
 * Every place that lists the files a collection's `dataSchema` claims, or the extensions it reads,
 * spells the claim decider's own lists: the readable extensions (`DATA_VARIANT_BY_EXTENSION`), the
 * announced ones (`ANNOUNCED_DATA_EXTENSIONS`) and `.npmrc`, the one credentials file read by name.
 * The code registry lives in the schema package, which cannot import these lists, and the guide and
 * code reference are prose, so each is held here: an extension added to the lists reds this file
 * until every listing names it.
 */

import { readFileSync } from 'node:fs';

import { CODE_REGISTRY } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { isClaimablePath } from '../src/projection/data-claims.js';
import { ANNOUNCED_DATA_EXTENSIONS, DATA_VARIANT_BY_EXTENSION } from '../src/projection/data-default-routes.js';
import { CollectionValidationSchema } from '../src/schemas/project-config.js';

const READABLE = [...DATA_VARIANT_BY_EXTENSION.keys()];
const ANNOUNCED = [...ANNOUNCED_DATA_EXTENSIONS];
const BY_EXTENSION = [...READABLE, ...ANNOUNCED];
/** The credentials file a claim reads by name: held to the decider below. */
const BY_NAME = '.npmrc';
const CLAIMABLE = [...BY_EXTENSION, BY_NAME];

/** `a, b or c`. */
const spoken = (items: readonly string[]): string => `${items.slice(0, -1).join(', ')} or ${items.at(-1) ?? ''}`;
const ticked = (items: readonly string[]): string[] => items.map((item) => `\`${item}\``);

const REPO = safePath.resolve(import.meta.dirname, '../../..');
const read = (path: string): string => readFileSync(safePath.join(REPO, path), 'utf8');

describe('the claimable-file lists', () => {
  it('match what the claim decider claims', () => {
    expect(BY_EXTENSION.every((extension) => isClaimablePath(`config/a${extension}`))).toBe(true);
    expect(isClaimablePath(`config/${BY_NAME}`)).toBe(true);
    expect(isClaimablePath('config/a.toml')).toBe(false);
  });

  it('are spelled by the code registry', () => {
    expect(CODE_REGISTRY.DATA_SCHEMA_INERT.description).toContain(`match no ${spoken(CLAIMABLE)} file`);
    expect(CODE_REGISTRY.DATA_SCHEMA_UNVALIDATED.fix).toContain(`a file with no parser yet (${ANNOUNCED.join(', ')})`);
  });

  it('are spelled by the project-config dataSchema description', () => {
    const description = CollectionValidationSchema.shape.dataSchema.description ?? '';
    const variants = [...new Set(DATA_VARIANT_BY_EXTENSION.values())].map((variant) => variant.toUpperCase());
    expect(description).toContain(`each ${spoken(variants)} file`);
    expect(description).toContain(`A claimed ${spoken([...ANNOUNCED, BY_NAME, '.yarnrc.yml'])} file`);
  });

  it('are spelled by the validation-codes reference', () => {
    const doc = read('docs/validation-codes.md');
    expect(doc).toContain(`its extension has no parser yet (${ticked(ANNOUNCED).join(', ')})`);
    expect(doc).toContain(`match no ${spoken(ticked(CLAIMABLE))} file`);
  });

  it('are spelled by the collection-validation guide', () => {
    const guide = read('docs/guides/collection-validation.md');
    expect(guide).toContain(`a data extension (${ticked(BY_EXTENSION).join(', ')}) or is an \`${BY_NAME}\``);
    expect(guide).toContain(`(${ticked(CLAIMABLE).join(', ')})`);
    expect(guide).toContain(`(${ticked(ANNOUNCED).join(' and ')} until they have one)`);
    expect(guide).toContain(`(${READABLE.join('/')}, plus ${[...ANNOUNCED, BY_NAME].join('/')}, which are reported unvalidated)`);
  });
});
