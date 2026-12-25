/**
 * `packages/cli/docs/resources.md` lists the relations about a file's content, with every column. The table
 * registry decides both; this holds the list to it, so a relation or column added later cannot go unlisted.
 */

import fs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { storedRelationSpecs } from '../src/projection/derived-table-registry.js';

const DOC = safePath.resolve(import.meta.dirname, '..', '..', 'cli', 'docs', 'resources.md');

/** The names in backticks in one cell, its remarks in parentheses left out. */
function namesIn(cell: string): string[] {
  return [...cell.replaceAll(/\([^()]*\)/gu, '').matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? '');
}

/** Each documented relation, as `[name, key, other columns]`: the rows under the content relations' heading. */
function documented(): Array<[string, string[], string[]]> {
  const section = fs.readFileSync(DOC, 'utf-8').split('**Content relations**')[1]?.split('\n\n')[1] ?? '';
  return section.split('\n').slice(2).map((row) => {
    const [, name = '', key = '', columns = ''] = row.split('|');
    return [namesIn(name)[0] ?? '', namesIn(key), namesIn(columns)];
  });
}

describe('the content relations the CLI reference lists', () => {
  it('are every blob-keyed table, each with its key and every other column', () => {
    const registered = storedRelationSpecs()
      .filter((spec) => spec.kind === 'projection' && spec.scope === 'blob')
      .map((spec) => {
        const key: readonly string[] = spec.primaryKey;
        const columns: readonly string[] = spec.columns;
        return [spec.name, [...key], columns.filter((column) => !key.includes(column))];
      });

    expect(documented()).toEqual(registered);
  });
});
