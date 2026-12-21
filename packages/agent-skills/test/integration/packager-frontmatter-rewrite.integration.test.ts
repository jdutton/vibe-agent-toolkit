import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { packageInPlace } from '../test-helpers.js';

import { buildExampleSkill } from './packager-test-helpers.js';

// `parent_spec` is defined in a second file: the rewriter must follow the `$ref`.
const SCHEMA = {
  type: 'object',
  properties: {
    parent_spec: { $ref: './defs.json#/$defs/SpecRef' },
    'adrs-cited': {
      type: 'array',
      items: { type: 'string', format: 'uri-reference' },
    },
  },
};

describe('packager rewrites frontmatter URI-refs with body parity (Gap 3)', () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-packager-fmt-'));
    // Lay out:
    //   <root>/vibe-agent-toolkit.config.yaml
    //   <root>/schemas/spec.schema.json
    //   <root>/skills/example/SKILL.md      (frontmatter has uri-ref fields + comment)
    //   <root>/docs/specs/parent.md          (linked from frontmatter)
    //   <root>/docs/adrs/0007.md             (linked from frontmatter array)
    mkdirSyncReal(safePath.join(projectRoot, 'schemas'), { recursive: true });
    mkdirSyncReal(safePath.join(projectRoot, 'skills', 'example'), { recursive: true });
    mkdirSyncReal(safePath.join(projectRoot, 'docs', 'specs'), { recursive: true });
    mkdirSyncReal(safePath.join(projectRoot, 'docs', 'adrs'), { recursive: true });

    writeFileSync(
      safePath.join(projectRoot, 'vibe-agent-toolkit.config.yaml'),
      [
        'resources:',
        '  collections:',
        '    specs:',
        '      include: ["skills/**/SKILL.md"]',
        '      validation:',
        '        frontmatterSchema: schemas/spec.schema.json',
        '        mode: permissive',
        '',
      ].join('\n'),
    );
    writeFileSync(
      safePath.join(projectRoot, 'schemas', 'spec.schema.json'),
      JSON.stringify(SCHEMA, null, 2),
    );
    writeFileSync(
      safePath.join(projectRoot, 'schemas', 'defs.json'),
      JSON.stringify({ $defs: { SpecRef: { type: 'string', format: 'uri-reference' } } }),
    );
    writeFileSync(
      safePath.join(projectRoot, 'skills', 'example', 'SKILL.md'),
      [
        '---',
        'name: example',
        'description: A test skill with frontmatter URI-refs exercising Gap 3 fix.',
        'parent_spec: ../../docs/specs/parent.md  # primary parent',
        'adrs-cited:',
        '  - ../../docs/adrs/0007.md  # storage decision',
        '---',
        '# Example',
        '',
        'See [parent](../../docs/specs/parent.md) and [adr](../../docs/adrs/0007.md).',
        '',
      ].join('\n'),
    );
    writeFileSync(safePath.join(projectRoot, 'docs', 'specs', 'parent.md'), '# Parent\n');
    writeFileSync(safePath.join(projectRoot, 'docs', 'adrs', '0007.md'), '# ADR 0007\n');
  });

  afterAll(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('rewrites frontmatter URI-refs to packaged output paths and preserves comments', async () => {
    const { outputPath } = await buildExampleSkill(projectRoot);

    const builtSkill = readFileSync(safePath.join(outputPath, 'SKILL.md'), 'utf-8');

    // Body links got rewritten to packaged relative paths (existing behavior).
    expect(builtSkill).toMatch(/\[parent\]\([^)]+parent\.md\)/);
    expect(builtSkill).not.toContain('[parent](../../docs/specs/parent.md)');

    // Frontmatter URI-refs got rewritten to the SAME target paths.
    // (Frontmatter and body should agree per spec #2 §8.)
    expect(builtSkill).not.toContain('parent_spec: ../../docs/specs/parent.md');
    expect(builtSkill).toMatch(/parent_spec: [^\s#]+parent\.md/);
    expect(builtSkill).not.toContain('- ../../docs/adrs/0007.md');
    expect(builtSkill).toMatch(/- [^\s#]+0007\.md/);

    // Inline comments on the rewritten fields survived.
    expect(builtSkill).toContain('# primary parent');
    expect(builtSkill).toContain('# storage decision');
  });
});

/**
 * The build's receipt when the collection schema cannot be loaded.
 *
 * `loadCollectionSchemas` used to swallow every failure — a missing file, a file
 * that is not JSON, a permission refusal — on the theory that `vat validate`
 * reports it elsewhere. `vat build` then shipped a SKILL.md whose frontmatter
 * URI-refs still named source-tree paths, with `hasErrors: false` and nothing to
 * say why. The failure now lands in the build's own issue list under the same
 * code `vat validate` uses for the same config.
 */
/** A project whose one collection declares `schemas/spec.schema.json`, written (or not) as given. */
function writeProjectWithSchema(schemaFileContent: string | undefined): string {
  const projectRoot = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-packager-fmt-broken-'));
  mkdirSyncReal(safePath.join(projectRoot, 'schemas'), { recursive: true });
  mkdirSyncReal(safePath.join(projectRoot, 'skills', 'example'), { recursive: true });
  writeFileSync(
    safePath.join(projectRoot, 'vibe-agent-toolkit.config.yaml'),
    [
      'resources:',
      '  collections:',
      '    specs:',
      '      include: ["skills/**/SKILL.md"]',
      '      validation:',
      '        frontmatterSchema: schemas/spec.schema.json',
      '',
    ].join('\n'),
  );
  if (schemaFileContent !== undefined) {
    writeFileSync(safePath.join(projectRoot, 'schemas', 'spec.schema.json'), schemaFileContent);
  }
  writeFileSync(
    safePath.join(projectRoot, 'skills', 'example', 'SKILL.md'),
    '---\nname: example\ndescription: A skill whose collection schema is broken.\n---\n# Example\n',
  );
  return projectRoot;
}

describe('packager reports a collection schema it could not load', () => {
  it.each([
    ['is missing', undefined],
    ['is not JSON', '{ not json'],
    ['refs a fragment its file lacks', JSON.stringify({ type: 'object', properties: { name: { $ref: '#/$defs/nope' } } })],
  ])('carries a FRONTMATTER_SCHEMA_ERROR issue naming the schema when it %s', async (_case, content) => {
    const projectRoot = writeProjectWithSchema(content);
    const skillPath = safePath.join(projectRoot, 'skills', 'example', 'SKILL.md');
    // In place: the finding is the subject; `packageSkill` lands only a package that passed its checks.
    const result = await packageInPlace(skillPath, {
      outputPath: safePath.join(projectRoot, 'dist', 'example'),
      formats: ['directory'],
    });
    const schemaIssues = (result.postBuildIssues ?? []).filter((i) => i.code === 'FRONTMATTER_SCHEMA_ERROR');
    expect(result.hasErrors).toBe(true);
    expect(schemaIssues).toHaveLength(1);
    expect(schemaIssues[0]?.message).toContain('schemas/spec.schema.json');
    expect(schemaIssues[0]?.message).toContain('"specs"');
    expect(schemaIssues[0]?.message).not.toContain("could not be loaded: schema '");
    rmSync(projectRoot, { recursive: true, force: true });
  });
});
