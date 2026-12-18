/**
 * A collection's `frontmatterSchema` loads through the one schema loader: its
 * cross-file `$ref`s resolve, a ref that does not is the collection's
 * FRONTMATTER_SCHEMA_ERROR naming the ref and its file, `validation.strictSchema`
 * compiles the collection's schemas under Ajv's strictSchema option, and the frontmatter link
 * check walks URI fields defined in any file of the closure.
 */
import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ResourceRegistry } from '../../src/resource-registry.js';
import type { CollectionValidation, ProjectConfig } from '../../src/schemas/project-config.js';
import { setupTempDirTestSuite, titleRefSchema, writeFileIn, writeSchemaFiles } from '../test-helpers.js';

const SCHEMA = 'schemas/doc.schema.json';
const DOC = 'docs/doc.md';
const UNKNOWN_FORMAT = { type: 'string', format: 'no-such-format' };

/** A registry over `config` holding the one document at {@link DOC}, validated. */
async function validateDoc(dir: string, config: ProjectConfig): Promise<Array<{ code: string; message: string }>> {
  const registry = new ResourceRegistry({ baseDir: dir, config });
  await registry.addResource(safePath.join(dir, DOC));
  const result = await registry.validate({ skipGitIgnoreCheck: true });
  return result.issues
    .filter((issue) => issue.code.startsWith('FRONTMATTER_'))
    .map(({ code, message }) => ({ code, message }));
}

/** A config whose one collection `docs` holds {@link DOC} under the given validation. */
function docsCollection(validation: Partial<CollectionValidation>): ProjectConfig {
  return { resources: { collections: { docs: { include: ['docs/**/*.md'], validation: { frontmatterSchema: SCHEMA, ...validation } } } } };
}

/** Write the schema files, one document whose frontmatter is `frontmatter`, and validate it under one collection. */
async function validateCollection(
  dir: string,
  schemas: Readonly<Record<string, object | string>>,
  frontmatter: string,
  validation: Partial<CollectionValidation> = {},
): Promise<Array<{ code: string; message: string }>> {
  writeSchemaFiles(dir, schemas);
  writeFileIn(dir, DOC, `---\n${frontmatter}\n---\n\n# Doc\n`);
  return validateDoc(dir, docsCollection(validation));
}

/** The one finding is the document failing the schema on `title`, not the schema failing to load. */
function expectTitleRejected(issues: ReadonlyArray<{ code: string; message: string }>): void {
  expect(issues.map((issue) => issue.code)).toEqual(['FRONTMATTER_SCHEMA_ERROR']);
  expect(issues[0]?.message).toContain("Frontmatter validation failed for 'title'");
}

/** A required `title` whose schema is the given `$ref`. */
function requiredTitle(ref: string): object {
  return titleRefSchema(ref, { required: ['title'] });
}

describe('collection frontmatterSchema through the schema loader (integration)', () => {
  const suite = setupTempDirTestSuite('collection-schema-refs-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('validates against a schema that $refs a sibling file', async () => {
    const schemas = { [SCHEMA]: requiredTitle('./title.json'), 'schemas/title.json': { type: 'string', minLength: 3 } };

    const issues = await validateCollection(suite.tempDir, schemas, 'title: "no"');

    expectTitleRejected(issues);
  });

  it('reports a $ref naming no file as the schema not loading, naming the ref and its file relative to the project', async () => {
    const issues = await validateCollection(suite.tempDir, { [SCHEMA]: requiredTitle('./absent.json') }, 'title: "title"');

    expect(issues.map((issue) => issue.code)).toEqual(['FRONTMATTER_SCHEMA_ERROR']);
    expect(issues[0]?.message).toContain(`$ref './absent.json' in ${SCHEMA}`);
    expect(issues[0]?.message).not.toContain(suite.tempDir);
  });

  it('compiles under Ajv\'s strictSchema option only when strictSchema is set', async () => {
    const schemas = { [SCHEMA]: requiredTitle('./title.json'), 'schemas/title.json': UNKNOWN_FORMAT };

    expect(await validateCollection(suite.tempDir, schemas, 'title: "title"')).toEqual([]);
    const strict = await validateCollection(suite.tempDir, schemas, 'title: "title"', { strictSchema: true });
    expect(strict.map((issue) => issue.code)).toEqual(['FRONTMATTER_SCHEMA_ERROR']);
    expect(strict[0]?.message).toContain('unknown format "no-such-format"');
  });

  it('keeps strictSchema per collection when two collections in one registry share a schema file', async () => {
    writeSchemaFiles(suite.tempDir, { [SCHEMA]: requiredTitle('./title.json'), 'schemas/title.json': UNKNOWN_FORMAT });
    writeFileIn(suite.tempDir, DOC, '---\ntitle: "title"\n---\n\n# Doc\n');
    const include = ['docs/**/*.md'];
    const config: ProjectConfig = {
      resources: {
        collections: {
          lax: { include, validation: { frontmatterSchema: SCHEMA } },
          strict: { include, validation: { frontmatterSchema: SCHEMA, strictSchema: true } },
        },
      },
    };

    const issues = await validateDoc(suite.tempDir, config);

    expect(issues.map((issue) => issue.code)).toEqual(['FRONTMATTER_SCHEMA_ERROR']);
    expect(issues[0]?.message).toContain('unknown format "no-such-format"');
  });

  it('checks a uri-reference field defined in a $ref-ed file for a broken link', async () => {
    const schemas = {
      [SCHEMA]: { type: 'object', properties: { parent: { $ref: './defs.json#/$defs/Parent' } } },
      'schemas/defs.json': { $defs: { Parent: { type: 'string', format: 'uri-reference' } } },
    };

    const issues = await validateCollection(suite.tempDir, schemas, 'parent: ./absent.md');

    expect(issues.map((issue) => issue.code)).toEqual(['FRONTMATTER_LINK_BROKEN']);
    expect(issues[0]?.message).toContain('parent');
  });
});
