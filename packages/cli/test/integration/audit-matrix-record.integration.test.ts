/** The audit matrix runs every shape it has, its record names nothing that is gone, and one fault that no shape of it shows. */
import { readdirSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FILES, recorded } from '../helpers/audit-matrix-suite.js';
import { documentOf, pairsOf, type ShapeName, SHAPES } from '../helpers/audit-matrix.js';

const scratch = tempDirTracker('audit-matrix-record-');
afterEach(() => {
  vi.unstubAllEnvs();
  scratch.cleanupAll();
});

describe('the audit matrix', () => {
  it('runs every shape in one of its files, and has every file', () => {
    expect(FILES.flat().toSorted((a, b) => a.localeCompare(b))).toEqual(Object.keys(SHAPES).toSorted((a, b) => a.localeCompare(b)));
    const files = readdirSync(import.meta.dirname).filter((name) => /^audit-matrix-\d+of\d+\./.test(name));
    expect(files.toSorted((a, b) => a.localeCompare(b))).toEqual(FILES.map((_shapes, at) => `audit-matrix-${String(at + 1)}of${String(FILES.length)}.integration.test.ts`).toSorted((a, b) => a.localeCompare(b)));
  });

  it('records no wrong twice, and none of a pair or a place it does not have', () => {
    const audits = new Set((Object.keys(SHAPES) as ShapeName[]).flatMap((shape) => pairsOf(shape).flatMap(({ fault, from }) => from.map((place) => `${shape} | ${fault} | ${place}`))));
    const lines = recorded();
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.filter((line) => !audits.has(line.slice(0, line.indexOf(': '))))).toEqual([]);
  });
});

/** A known fault: when --user rates its findings by the config, as an audit of a path does, this goes red. Then expect `[]`. */
it('leaves out what the config ignores for a path, and not yet with --user', async () => {
  const code = 'PACKAGED_AGENT_INSTRUCTION_FILE';
  const claude = scratch.create();
  plantFiles(claude, {
    'vibe-agent-toolkit.config.yaml': `skills:\n  include: ["skills/*/SKILL.md"]\n  defaults:\n    validation:\n      severity:\n        ${code}: ignore\n`,
    'plugins/plug/.claude-plugin/plugin.json': '{"name":"plug","version":"1.0.0"}',
    'plugins/plug/CLAUDE.md': '# Notes for work on it\n',
  });
  const saysOf = async (way: string, path: string): Promise<string[]> => (await documentOf(way, path, {})).findings.map((finding) => finding.code).filter((found) => found === code);
  expect(await saysOf('named', safePath.join(claude, 'plugins/plug'))).toEqual([]);
  expect(await saysOf('with --user', claude)).toEqual([code]);
});
