/**
 * `vat doctor`'s configuration check loads and COMPILES each collection schema
 * through the one schema loader, so it checks the whole `$ref` closure, not only
 * the root file: a `$ref` naming no file is a missing schema, a file in the
 * closure that does not parse or compile is an invalid one, and a network path
 * is reported unreadable (that it is never opened is pinned in the resources
 * package, `schema-loader-share.test.ts`).
 */
import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkConfigValid } from '../../src/commands/doctor.js';

const ROOT_SCHEMA = 'schemas/doc.schema.json';

/** Write a config whose one collection `docs` declares `schema` under the given extra validation YAML. */
function writeConfig(projectDir: string, schema: string, extra = ''): void {
  writeFileSync(
    safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'),
    `resources:\n  collections:\n    docs:\n      include: ['docs/*.md']\n      validation:\n        frontmatterSchema: '${schema}'\n${extra}`,
  );
}

/** Write a config whose one collection declares only a `dataSchema`. */
function writeDataConfig(projectDir: string, schema: string): void {
  writeFileSync(
    safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'),
    `resources:\n  collections:\n    docs:\n      include: ['docs/*.md']\n      validation:\n        dataSchema: '${schema}'\n`,
  );
}

/** Write the root schema (whose `title` is `$ref: ./title.json`) and `schemas/title.json` holding `title`, if given. */
function writeClosure(projectDir: string, title: string | undefined): void {
  mkdirSyncReal(safePath.join(projectDir, 'schemas'), { recursive: true });
  writeFileSync(
    safePath.join(projectDir, ROOT_SCHEMA),
    JSON.stringify({ type: 'object', properties: { title: { $ref: './title.json' } } }),
  );
  if (title !== undefined) writeFileSync(safePath.join(projectDir, 'schemas/title.json'), title);
}

/** Assert the doctor check failed on a `$ref` naming no file, reporting the missing schema and the ref with its file. */
function expectMissingRefReported(result: ReturnType<typeof checkConfigValid>): void {
  expect(result.outcome).toBe('fail');
  expect(result.message).toContain(`Missing: ${ROOT_SCHEMA}`);
  expect(result.message).toContain(`$ref './title.json' in ${ROOT_SCHEMA}`);
}

/** Assert the doctor check failed on an invalid root schema, saying what is wrong with it. */
function expectInvalidReported(result: ReturnType<typeof checkConfigValid>, detail: string): void {
  expect(result.outcome).toBe('fail');
  expect(result.message).toContain(`Invalid: ${ROOT_SCHEMA}`);
  expect(result.message).toContain(detail);
}

describe('vat doctor checks the whole schema closure (integration)', () => {
  const suite = setupSyncTempDirSuite('vat-doctor-closure');
  let projectDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    projectDir = suite.getTempDir();
    writeConfig(projectDir, ROOT_SCHEMA);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes when every file in the closure loads and compiles', () => {
    writeClosure(projectDir, JSON.stringify({ type: 'string' }));

    expect(checkConfigValid(projectDir).outcome).toBe('pass');
  });

  it('reports a $ref naming no file as missing, naming the ref and its file relative to the project', () => {
    writeClosure(projectDir, undefined);

    const result = checkConfigValid(projectDir);

    expectMissingRefReported(result);
    expect(result.message).not.toContain(projectDir);
  });

  it('reports a file in the closure that does not parse as invalid', () => {
    writeClosure(projectDir, '{ not json');

    expectInvalidReported(checkConfigValid(projectDir), 'does not parse');
  });

  it('names an invalid root schema once, with what is wrong with it', () => {
    writeClosure(projectDir, JSON.stringify({ type: 'string' }));
    writeFileSync(safePath.join(projectDir, ROOT_SCHEMA), '{ not json');

    const invalid = checkConfigValid(projectDir).message.split('\n').find((line) => line.includes('Invalid:'));

    expect(invalid).toContain(`Invalid: ${ROOT_SCHEMA} (does not parse`);
    expect(invalid?.split(ROOT_SCHEMA)).toHaveLength(2);
  });

  it('reports a closure that loads but does not compile under the collection strictSchema as invalid', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeClosure(projectDir, JSON.stringify({ type: 'string', format: 'no-such-format' }));
    expect(checkConfigValid(projectDir).outcome).toBe('pass');
    writeConfig(projectDir, ROOT_SCHEMA, '        strictSchema: true\n');

    expectInvalidReported(checkConfigValid(projectDir), 'unknown format "no-such-format"');
  });

  it('loads a dataSchema closure too, counting it as a referenced schema file', () => {
    writeClosure(projectDir, JSON.stringify({ type: 'string' }));
    writeDataConfig(projectDir, ROOT_SCHEMA);

    const result = checkConfigValid(projectDir);

    expect(result.outcome).toBe('pass');
    expect(result.message).toContain('Schema files: 1 referenced');
  });

  it('reports a dataSchema $ref naming no file as missing, naming the ref and its file', () => {
    writeClosure(projectDir, undefined);
    writeDataConfig(projectDir, ROOT_SCHEMA);

    const result = checkConfigValid(projectDir);

    expectMissingRefReported(result);
  });

  it('names a missing schema once when two references name it', () => {
    writeConfig(projectDir, 'schemas/none.json', "        dataSchema: 'schemas/none.json'\n");

    const result = checkConfigValid(projectDir);

    expect(result.outcome).toBe('fail');
    expect(result.message.split('schemas/none.json')).toHaveLength(2);
  });

  it('reports a network path as the schema unreadable', () => {
    writeConfig(projectDir, '//evil-host/share/s.json');

    const result = checkConfigValid(projectDir);

    expect(result.outcome).toBe('fail');
    expect(result.message).toContain('Unreadable: //evil-host/share/s.json');
  });
});
