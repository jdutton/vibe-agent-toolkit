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
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/fs';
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

/** Write the root schema (whose `title` is `$ref: ./title.json`) and `schemas/title.json` holding `title`, if given. */
function writeClosure(projectDir: string, title: string | undefined): void {
  mkdirSyncReal(safePath.join(projectDir, 'schemas'), { recursive: true });
  writeFileSync(
    safePath.join(projectDir, ROOT_SCHEMA),
    JSON.stringify({ type: 'object', properties: { title: { $ref: './title.json' } } }),
  );
  if (title !== undefined) writeFileSync(safePath.join(projectDir, 'schemas/title.json'), title);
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
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes when every file in the closure loads and compiles', () => {
    writeClosure(projectDir, JSON.stringify({ type: 'string' }));

    expect(checkConfigValid().outcome).toBe('pass');
  });

  it('reports a $ref naming no file as missing, naming the ref and its file relative to the project', () => {
    writeClosure(projectDir, undefined);

    const result = checkConfigValid();

    expect(result.outcome).toBe('fail');
    expect(result.message).toContain(`Missing: ${ROOT_SCHEMA}`);
    expect(result.message).toContain(`$ref './title.json' in ${ROOT_SCHEMA}`);
    expect(result.message).not.toContain(projectDir);
  });

  it('reports a file in the closure that does not parse as invalid', () => {
    writeClosure(projectDir, '{ not json');

    const result = checkConfigValid();

    expect(result.outcome).toBe('fail');
    expect(result.message).toContain(`Invalid: ${ROOT_SCHEMA}`);
    expect(result.message).toContain('does not parse');
  });

  it('names an invalid root schema once, with what is wrong with it', () => {
    writeClosure(projectDir, JSON.stringify({ type: 'string' }));
    writeFileSync(safePath.join(projectDir, ROOT_SCHEMA), '{ not json');

    const invalid = checkConfigValid().message.split('\n').find((line) => line.includes('Invalid:'));

    expect(invalid).toContain(`Invalid: ${ROOT_SCHEMA} (does not parse`);
    expect(invalid?.split(ROOT_SCHEMA)).toHaveLength(2);
  });

  it('reports a closure that loads but does not compile under the collection strictSchema as invalid', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeClosure(projectDir, JSON.stringify({ type: 'string', format: 'no-such-format' }));
    expect(checkConfigValid().outcome).toBe('pass');
    writeConfig(projectDir, ROOT_SCHEMA, '        strictSchema: true\n');

    const result = checkConfigValid();

    expect(result.outcome).toBe('fail');
    expect(result.message).toContain(`Invalid: ${ROOT_SCHEMA}`);
    expect(result.message).toContain('unknown format "no-such-format"');
  });

  it('reports a network path as the schema unreadable', () => {
    writeConfig(projectDir, '//evil-host/share/s.json');

    const result = checkConfigValid();

    expect(result.outcome).toBe('fail');
    expect(result.message).toContain('Unreadable: //evil-host/share/s.json');
  });
});
