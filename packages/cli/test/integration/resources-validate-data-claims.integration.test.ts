/**
 * Each verb's crawl admits the files a collection's `dataSchema` claims, or not, by the verb's own
 * ruling, pinned here by driving the verbs themselves rather than the loader:
 *
 * - `resources validate` and `resources scan` admit them; a path argument scopes the claims as it
 *   scopes `include`, so `resources validate <path>` validates the claimed files under the path
 *   only and reports no `DATA_SCHEMA_INERT` (a subtree cannot tell a collection that claims nothing
 *   from one whose files lie elsewhere), while the project root as the path is a whole run;
 * - `--collection` scopes data-schema validation, and the inert report, to that collection;
 * - the skills lanes admit none (`rag index`'s case lives in `rag-index-disk-lane.integration.test.ts`);
 * - the pipeline-oracles `resources` lane's restatement admits what its builder admits.
 *
 * One tree, built once; each case drives one verb over it, in process. Measured wall time: 1.6 s
 * for the file, 1.3 s of it importing; the eight cases take 0.3 s.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';

import type { Finding } from '@vibe-agent-toolkit/schema';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, createSymlink, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as YAML from 'yaml';

import { withAuditRun } from '../../src/commands/audit.js';
import { scanCommand } from '../../src/commands/resources/scan.js';
import { runResourcesValidatePhase, type ValidateOptions } from '../../src/commands/resources/validate.js';
import { captureEnumerationSnapshot, laneById } from '../../src/pipeline-oracles/index.js';
import { runSkillRegistries } from '../../src/utils/skill-registries.js';
import { type TreeFile, writeTree } from '../fault-matrix/cases/tree-files.js';
import { inResourcesValidateRun } from '../helpers/in-run.js';
import { captureCommand } from '../helpers/stdout-capture.js';

const CONFIG = `resources:
  collections:
    data:
      include: ['{config,other}/**/*.json']
      validation:
        dataSchema: schemas/data.json
    idle:
      include: ['notes/**/*.json']
      validation:
        dataSchema: schemas/data.json
`;

/** Every file of the tree, by project-relative path: both JSON files lack the schema's `name`. */
const FILES: readonly TreeFile[] = [
  ['vibe-agent-toolkit.config.yaml', CONFIG],
  ['schemas/data.json', JSON.stringify({ type: 'object', required: ['name'] })],
  ['config/a.json', '{ "other": 1 }\n'],
  ['other/b.json', '{ "other": 2 }\n'],
  ['README.md', '# Readme\n'],
];

/** The two claimed files' data-schema errors, as {@link codeAt} renders them. */
const BOTH_ERRORS = ['DATA_SCHEMA_ERROR config/a.json', 'DATA_SCHEMA_ERROR other/b.json'];

let root: string;

beforeAll(() => {
  root = mkdtempSync(safePath.join(normalizedTmpdir(), 'validate-data-claims-'));
  writeTree(root, FILES);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The finding's code and its location (project-relative already), if it has one. */
function codeAt(finding: Finding): string {
  return `${finding.code} ${toForwardSlash(finding.location ?? '')}`.trimEnd();
}

/**
 * `vat resources validate [path]` over the tree, as the verb runs it, and its data-schema findings.
 *
 * @param pathArg - The path argument, project-relative (`''` is the root itself); none for the whole project
 * @param options - The command's options
 * @param project - The project root (the shared tree by default)
 * @returns The data-schema findings, sorted
 */
async function validateFindings(pathArg: string | undefined, options: ValidateOptions = {}, project = root, codes: (code: string) => boolean = isDataSchemaCode): Promise<string[]> {
  const absolutePath = pathArg === undefined ? undefined : safePath.join(project, pathArg);
  const { report } = await inResourcesValidateRun(project, (run) => runResourcesValidatePhase(absolutePath, options, run));
  const findings = 'findings' in report ? report.findings : [];
  return findings.filter((finding) => codes(finding.code)).map(codeAt).sort((a, b) => a.localeCompare(b));
}

/** Whether a code is a data-schema code. */
function isDataSchemaCode(code: string): boolean {
  return code.startsWith('DATA_SCHEMA_');
}

/** A project whose one collection claims every data file under `config` (a plain-directory include). */
const CONFIG_DIRECTORY_CLAIM = 'resources:\n  collections:\n    linked:\n      include: [config]\n      validation:\n        dataSchema: schemas/data.json\n';

describe('resources validate admits data claims scoped to its path argument', () => {
  it('validates only the claimed file under the path, and reports no inert collection', async () => {
    expect(await validateFindings('config')).toEqual(['DATA_SCHEMA_ERROR config/a.json']);
  });

  it('validates every claimed file without a path, and reports the idle collection once', async () => {
    expect(await validateFindings(undefined)).toEqual([...BOTH_ERRORS, 'DATA_SCHEMA_INERT']);
  });

  it('treats the project root as the path as a whole run, the idle collection reported', async () => {
    expect(await validateFindings('')).toEqual([...BOTH_ERRORS, 'DATA_SCHEMA_INERT']);
  });
});

describe('resources validate --collection scopes data-schema validation to that collection', () => {
  it.each([
    { collection: 'data', expected: BOTH_ERRORS },
    { collection: 'idle', expected: ['DATA_SCHEMA_INERT'] },
  ])('reports only $collection\'s data findings', async ({ collection, expected }) => {
    expect(await validateFindings(undefined, { collection })).toEqual(expected);
  });
});

describe('resources validate --collection keeps a claimed path no file was admitted for', () => {
  // A plain-directory include: the collection's document matcher reads `config` as
  // `**/config/**/*.{md,json}`, which a `.yaml` never matches; the claim takes every data file under
  // it. The registry answers a never-admitted path's membership with the claim decider, so every
  // finding at the path is kept.
  it.skipIf(symlinkCapability() === null)('reports the claimed link under the named collection', async () => {
    const capability = symlinkCapability();
    if (capability === null) throw new Error('gated by skipIf');
    const project = mkdtempSync(safePath.join(normalizedTmpdir(), 'validate-data-claims-link-'));
    try {
      writeTree(project, [
        ['vibe-agent-toolkit.config.yaml', CONFIG_DIRECTORY_CLAIM],
        ['schemas/data.json', JSON.stringify({ type: 'object' })],
        ['elsewhere/real.yaml', 'a: 1\n'],
        ['README.md', '# Readme\n'],
      ]);
      mkdirSyncReal(safePath.join(project, 'config'));
      createSymlink(capability, '../elsewhere/real.yaml', safePath.join(project, 'config/link.yaml'), 'file');

      expect(await validateFindings(undefined, { collection: 'linked' }, project)).toEqual(['DATA_SCHEMA_UNVALIDATED config/link.yaml']);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('resources validate --collection keeps every finding at a claimed file the run could not read', () => {
  it.skipIf(CANNOT_DENY_READS)('reports its RESOURCE_UNREADABLE and its DATA_SCHEMA_UNVALIDATED', async () => {
    const project = mkdtempSync(safePath.join(normalizedTmpdir(), 'validate-data-claims-unreadable-'));
    try {
      writeTree(project, [
        ['vibe-agent-toolkit.config.yaml', CONFIG_DIRECTORY_CLAIM],
        ['schemas/data.json', JSON.stringify({ type: 'object' })],
        ['config/a.yaml', 'a: 1\n'],
        ['README.md', '# Readme\n'],
      ]);
      chmodSync(safePath.join(project, 'config/a.yaml'), 0o000);
      const located = (code: string): boolean => code === 'RESOURCE_UNREADABLE' || isDataSchemaCode(code);
      expect(await validateFindings(undefined, { collection: 'linked' }, project, located)).toEqual([
        'DATA_SCHEMA_UNVALIDATED config/a.yaml',
        'RESOURCE_UNREADABLE config/a.yaml',
      ]);
    } finally {
      chmodSync(safePath.join(project, 'config/a.yaml'), 0o644);
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('resources scan --collection counts a claimed file the run could not read as that collection\'s', () => {
  it.skipIf(CANNOT_DENY_READS)('counts the unreadable claimed file and not an unreadable document outside the collection', async () => {
    const project = mkdtempSync(safePath.join(normalizedTmpdir(), 'scan-data-claims-unreadable-'));
    const unreadable = ['config/a.yaml', 'notes.md'].map((path) => safePath.join(project, path));
    try {
      writeTree(project, [
        ['vibe-agent-toolkit.config.yaml', CONFIG_DIRECTORY_CLAIM],
        ['schemas/data.json', JSON.stringify({ type: 'object' })],
        ['config/a.yaml', 'a: 1\n'],
        ['notes.md', '# Notes\n'],
        ['README.md', '# Readme\n'],
      ]);
      for (const path of unreadable) chmodSync(path, 0o000);
      const { stdout, stderr, exited } = await captureCommand(() => scanCommand(project, { collection: 'linked' }));
      const document = YAML.parseAllDocuments(stdout)[0]?.toJS() as { examined: number; findings: { code: string; location?: string }[] };

      // RESOURCE_UNREADABLE is an error: the scan fails on it.
      expect(exited, `${stdout}\n${stderr}`).toBe(1);
      expect(document.examined).toBe(1);
      expect(document.findings.map(({ code, location }) => `${code} ${toForwardSlash(location ?? '')}`)).toEqual(['RESOURCE_UNREADABLE config/a.yaml']);
    } finally {
      for (const path of unreadable) chmodSync(path, 0o644);
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('resources scan admits data claims', () => {
  it('lists both claimed JSON files beside the document', async () => {
    const { stdout, stderr, exited } = await captureCommand(() => scanCommand(root, { verbose: true }));
    // The first document is where the real process ended: the stubbed exit throws, and the verb's
    // catch publishes a second one.
    const document = YAML.parseAllDocuments(stdout)[0]?.toJS() as { data: { files: { path: string }[] } };

    expect(exited, `${stdout}\n${stderr}`).toBe(0);
    expect(document.data.files.map(({ path }) => path).sort((a, b) => a.localeCompare(b))).toEqual(['config/a.json', 'other/b.json', 'README.md']);
  });
});

describe('the skills lanes admit no data claim', () => {
  it('crawls the root registry without either claimed JSON file', async () => {
    const registry = await withAuditRun(root, (run) => runSkillRegistries(run).forRoot(root, { outputs: [], unreadable: 'refuse' }));

    expect(registry.getAllResources().map((resource) => toForwardSlash(safePath.relative(root, resource.filePath)))).toEqual(['README.md']);
  });
});

describe('the pipeline-oracles resources lane restates its data claims', () => {
  it('enumerates the claimed files its builder admits, with no restatement drift', async () => {
    const snapshot = await captureEnumerationSnapshot(laneById('resources'), { corpusRoot: root, corpus: 'data-claims' });

    expect(snapshot.buildError).toBeUndefined();
    expect(snapshot.restatementDrift).toEqual([]);
    expect(snapshot.admitted).toEqual(expect.arrayContaining(['config/a.json', 'other/b.json']));
  });
});
