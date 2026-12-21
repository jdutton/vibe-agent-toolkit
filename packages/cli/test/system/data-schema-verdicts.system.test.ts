/**
 * `vat validate` serves each claimed data file's dataSchema verdict from the projection store:
 * counted, not timed, from the `vat validate` process.
 *
 * One corpus holding every verdict kind, under three collections (one schema `$refs` a sibling file,
 * one names a schema that does not exist): verdicts the bytes decide (a pass, errors in a JSON file,
 * in a multi-document YAML file and in a JSON Lines file, a malformed file, a repeated YAML key, two
 * keys VAT cannot tell apart), a run-decided refusal (a file nested past the parse cap), every
 * routing reason (excluded, a credentials file, two allowlisted files), a symbolic link, and the
 * claim of a schema that fails to load:
 *
 * - store off, store-on cold and store-on warm report the same data-schema findings, in order;
 * - cold computes and files only the verdicts the bytes decide;
 * - warm, unchanged: every filed verdict served, none computed; the run refusal alone is extracted
 *   again, and no other claimed file's bytes are read.
 *
 * What an edit recomputes is `collection-data-schema.integration.test.ts`'s claim, in process.
 */

import { DEFAULT_PARSE_LIMITS } from '@vibe-agent-toolkit/resources';
import { compareCodeUnits, safePath, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { freshValidateArm, probed, validateCounts, validateCountsSuite, type ValidateArm, type ValidateRunCounts } from '../helpers/work-counters-validate.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const context = validateCountsSuite('vat-data-schema-verdicts-', import.meta.url);

/** The claimed files whose verdict the bytes decide: computed and filed cold, served warm. */
const STORED = [
  'config/pass.json',
  'config/errors.json',
  'config/malformed.json',
  'data/pass.yaml',
  'data/duplicate.yaml',
  'data/indistinct.yaml',
  'data/multi.yaml',
  'data/lines.jsonl',
];

/** Nested one level past the parse cap: refused by the run, never stored, extracted every run. */
const RUN_REFUSED = 'config/nested.json';

/** A symbolic link the settings collection claims: never followed. */
const LINK = 'config/link.json';

const LINKS = symlinkCapability();

const depth = DEFAULT_PARSE_LIMITS.outputDepth + 1;

const CORPUS: Readonly<Record<string, string>> = {
  'vibe-agent-toolkit.config.yaml': [
    'resources:',
    '  extractors:',
    '    data:',
    '      exclude: ["config/excluded.json"]',
    '  collections:',
    '    settings:',
    '      include: ["config/**/*.json", "config/.npmrc", "config/.yarnrc.yml"]',
    '      validation:',
    '        dataSchema: schemas/settings.json',
    '    records:',
    '      include: ["data/**/*.yaml", "data/**/*.jsonl"]',
    '      validation:',
    '        dataSchema: schemas/record.json',
    '    unloadable:',
    '      include: ["loose/**/*.json"]',
    '      validation:',
    '        dataSchema: schemas/missing.json',
    '',
  ].join('\n'),
  'schemas/settings.json': '{"type": "object", "properties": {"spec": {"$ref": "./spec.json"}}, "required": ["spec"]}\n',
  'schemas/spec.json': '{"type": "object", "properties": {"size": {"type": "integer"}}}\n',
  'schemas/record.json': '{"type": "object", "required": ["name"]}\n',
  'config/pass.json': '{"spec": {"size": 1}}\n',
  'config/errors.json': '{"spec": {"size": "large"}}\n',
  'config/malformed.json': '{"spec": \n',
  [RUN_REFUSED]: `${'['.repeat(depth)}${']'.repeat(depth)}`,
  'config/excluded.json': '{"spec": {"size": 1}}\n',
  'config/.docker/config.json': '{"auths": {}}\n',
  'config/.npmrc': 'registry=https://registry.example.invalid/\n',
  'config/.yarnrc.yml': 'npmRegistryServer: "https://registry.example.invalid"\n',
  'data/pass.yaml': 'name: one\n',
  'data/duplicate.yaml': 'name: one\nname: two\n',
  // The string `~` and null: two keys to YAML, one key to VAT's rows.
  'data/indistinct.yaml': '"~": 1\n~: 2\n',
  'data/multi.yaml': 'name: one\n---\nother: 1\n',
  'data/lines.jsonl': '{"name": "a"}\n{"other": 1}\n',
  'loose/any.json': '{}\n',
};

/** Every data-schema finding's location, sorted: one finding per file but the passes. */
const FINDING_LOCATIONS = [
  'config/.docker/config.json',
  'config/.npmrc',
  'config/.yarnrc.yml',
  'config/errors.json',
  'config/excluded.json',
  ...(LINKS === null ? [] : [LINK]),
  'config/malformed.json',
  RUN_REFUSED,
  'data/duplicate.yaml',
  'data/indistinct.yaml',
  'data/lines.jsonl',
  'data/multi.yaml',
  'loose/any.json',
];

/** Write the corpus (the link where links can be made) and commit it; returns the project root. */
function plant(): string {
  const cwd = safePath.join(context.createTempDir(), 'corpus');
  writeFileTree(cwd, CORPUS);
  if (LINKS !== null) createSymlink(LINKS, 'pass.json', safePath.join(cwd, LINK), 'file');
  commitTestFixture(cwd);
  return cwd;
}

/** One finding of the report. */
interface Finding {
  readonly code: string;
  readonly location: string;
}

/** The report's data-schema findings, in report order. */
function findingsOf(counts: ValidateRunCounts): Finding[] {
  const report = parse(counts.stdout) as { findings?: Finding[] };
  return (report.findings ?? []).filter((finding) => finding.code.startsWith('DATA_SCHEMA_'));
}

/** The verdict and extraction counters of the validate process. */
function verdictCounts(counts: ValidateRunCounts): Partial<Record<WorkCounter, number>> {
  const names: WorkCounter[] = ['dataSchema.verdicts.served', 'dataSchema.verdicts.computed', 'dataSchema.verdicts.written', 'dataSchema.extracted'];
  return Object.fromEntries(names.map((name) => [name, counts.parent[name]]));
}

/**
 * How often the validate process opened each stored verdict's file of the project at `cwd` to read,
 * by the probe. A warm admission opens each file once and reads nothing (its readability check,
 * counted `fs.stat`), so the probe alone cannot tell a read from it: the content counters do.
 */
function storedOpens(cwd: string, counts: ValidateRunCounts): Record<string, number> {
  return Object.fromEntries(STORED.map((path) => [path, counts.parentReads.get(probed(cwd, path)) ?? 0]));
}

/** The bytes the validate process read: from disk and from git. */
function contentReads(counts: ValidateRunCounts): readonly [number, number] {
  return [counts.parent['content.read'], counts.parent['content.gitRead']];
}

describe('vat validate: data-schema verdicts served from the store', () => {
  let cwd: string;
  let arm: ValidateArm;
  let storeOff: ValidateRunCounts;
  let cold: ValidateRunCounts;
  let warm: ValidateRunCounts;

  beforeAll(async () => {
    cwd = plant();
    storeOff = await validateCounts(context, cwd, freshValidateArm(context, true));
    arm = freshValidateArm(context, false);
    cold = await validateCounts(context, cwd, arm);
    warm = await validateCounts(context, cwd, arm);
  });

  it('reports the same findings, in the same order, with the same exit status, store off, cold and warm, covering every verdict kind', () => {
    const findings = findingsOf(storeOff);
    expect(findings.map(({ location }) => location).toSorted(compareCodeUnits)).toEqual(FINDING_LOCATIONS);
    expect(findingsOf(cold)).toEqual(findings);
    expect(findingsOf(warm)).toEqual(findings);
    expect([cold.status, warm.status]).toEqual([storeOff.status, storeOff.status]);
  });

  it('computes every verdict with the store off, serving and filing none', () => {
    expect(verdictCounts(storeOff)).toEqual({
      'dataSchema.verdicts.served': 0,
      'dataSchema.verdicts.computed': STORED.length,
      'dataSchema.verdicts.written': 0,
      'dataSchema.extracted': STORED.length + 1,
    });
  });

  it('computes and files cold only the verdicts the bytes decide', () => {
    expect(verdictCounts(cold)).toEqual({
      'dataSchema.verdicts.served': 0,
      'dataSchema.verdicts.computed': STORED.length,
      'dataSchema.verdicts.written': STORED.length,
      // The run refusal is extracted too, and neither computed nor filed.
      'dataSchema.extracted': STORED.length + 1,
    });
  });

  it('serves every filed verdict warm, extracting only the run refusal and reading no other claimed bytes', () => {
    expect(verdictCounts(warm)).toEqual({
      'dataSchema.verdicts.served': STORED.length,
      'dataSchema.verdicts.computed': 0,
      'dataSchema.verdicts.written': 0,
      'dataSchema.extracted': 1,
    });
    // The refusal yields no rows: no row set is extracted warm.
    expect(warm.parent['rowSet.extracted']).toBe(0);
    // The run refusal's bytes, read again from the run's tree snapshot, and nothing else.
    expect(contentReads(warm)).toEqual([0, 1]);
    expect(storedOpens(cwd, warm)).toEqual(Object.fromEntries(STORED.map((path) => [path, 1])));
    // Positive control: the cold run read every stored verdict's bytes, from git.
    expect(contentReads(cold)[1]).toBeGreaterThanOrEqual(STORED.length);
  });
});
