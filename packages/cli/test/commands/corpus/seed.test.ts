import { mkdtempSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { loadSeedFile } from '../../../src/commands/corpus/seed.js';
import { TEXT_ENCODINGS } from '../../helpers/encoded-json.js';

function writeSeed(content: string | Buffer): string {
  const dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-seed-'));
  const file = safePath.join(dir, 'seed.yaml');
  writeFileSync(file, content);
  return file;
}

const METADATA = `    bucket: official
    confidence: first-party
    maturity: production`;

describe('loadSeedFile', () => {
  it('parses a minimal seed with one entry', () => {
    const file = writeSeed(`
plugins:
  - source: .
    name: vibe-agent-toolkit
${METADATA}
`);
    const seed = loadSeedFile(file);
    expect(seed.plugins).toHaveLength(1);
    expect(seed.plugins[0]).toEqual({
      source: '.',
      name: 'vibe-agent-toolkit',
      bucket: 'official',
      confidence: 'first-party',
      maturity: 'production',
    });
  });

  it.each(TEXT_ENCODINGS)('parses one written in %s', (_name, encode) => {
    const file = writeSeed(encode(`plugins:\n  - source: .\n    name: encoded\n${METADATA}\n`));
    expect(loadSeedFile(file).plugins.map(({ name }) => name)).toEqual(['encoded']);
  });

  it('parses an entry with a validation block', () => {
    const file = writeSeed(`
plugins:
  - source: https://github.com/foo/bar.git
    name: bar
${METADATA}
    validation:
      severity:
        SKILL_DESCRIPTION_FILLER_OPENER: ignore
      allow:
        - code: LINK_TO_NAVIGATION_FILE
          reason: README link is intentional
`);
    const seed = loadSeedFile(file);
    expect(seed.plugins[0]?.validation?.severity).toEqual({
      SKILL_DESCRIPTION_FILLER_OPENER: 'ignore',
    });
    expect(seed.plugins[0]?.validation?.allow).toEqual([
      { code: 'LINK_TO_NAVIGATION_FILE', reason: 'README link is intentional' },
    ]);
  });

  it('rejects a seed with duplicate sources', () => {
    const file = writeSeed(`
plugins:
  - source: .
    name: a
${METADATA}
  - source: .
    name: b
${METADATA}
`);
    expect(() => loadSeedFile(file)).toThrow(/duplicate source/i);
  });

  it('rejects a seed with duplicate names', () => {
    const file = writeSeed(`
plugins:
  - source: a/b
    name: same
${METADATA}
  - source: c/d
    name: same
${METADATA}
`);
    expect(() => loadSeedFile(file)).toThrow(/duplicate name/i);
  });

  it('rejects a seed missing a required field', () => {
    const file = writeSeed(`
plugins:
  - source: .
${METADATA}
`);
    expect(() => loadSeedFile(file)).toThrow(/name/i);
  });

  it('rejects an entry missing one of the metadata fields', () => {
    const file = writeSeed(`
plugins:
  - source: .
    name: foo
    confidence: first-party
    maturity: production
`);
    expect(() => loadSeedFile(file)).toThrow(/bucket/i);
  });

  it('rejects an entry with an invalid bucket value', () => {
    const file = writeSeed(`
plugins:
  - source: .
    name: foo
    bucket: not-a-valid-value
    confidence: first-party
    maturity: production
`);
    expect(() => loadSeedFile(file)).toThrow();
  });

  it('rejects a seed file that does not exist', () => {
    expect(() => loadSeedFile('/nonexistent/path/seed.yaml')).toThrow(/not found|ENOENT/i);
  });

  it('rejects a seed file with malformed YAML', () => {
    const file = writeSeed('not: valid: yaml: ::');
    expect(() => loadSeedFile(file)).toThrow();
  });
});
