/**
 * The rows of an adopter's maps, kept in the store: what a run with nothing changed does not do again, what each edit
 * makes it do, what the store's files hold of a credential file, and rows lost half way.
 */

import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { thisRuntimeDigest } from '@vibe-agent-toolkit/projection-sqlite';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV, TEST_EVICT_ROW_SET_ENV, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { resetLoadedConfigCache } from '../../src/utils/config-loader.js';
import { askAll, NO_REDUCES, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { storeFileIn } from '../helpers/store-faults.js';
import { captureStderr } from '../projection-store-test-doubles.js';

const TOKEN = 'made-up-token-73';
const CONFIG = 'vibe-agent-toolkit.config.yaml';
const WORDS = 'tools/words.ts';

const CONFIG_TEXT = JSON.stringify({ resources: { maps: {
  raw_words: { module: './tools/map.ts', include: ['docs/**'], parameters: { limit: 2 } },
  raw_stops: { module: './tools/stops.ts', include: ['docs/b.txt', '**/.env'] },
  data_names: { module: './tools/names.ts', include: ['data/**'] },
} } });
const MAP_TEXT = `import { defineMap } from 'vibe-agent-toolkit/authoring';
import { words } from './words.ts';
export default defineMap({ input: { kinds: ['raw'] }, parameters: { limit: { type: 'integer' } }, tables: { words: { word: { type: 'text', max: 64 } } },
  map: ({ text, parameters }) => ({ words: words(text).slice(0, parameters.limit).map((word) => ({ word })) }) });\n`;
const TREE = {
  [CONFIG]: CONFIG_TEXT,
  'tools/map.ts': MAP_TEXT,
  [WORDS]: String.raw`export const words = (text: string): string[] => text.split(/\s+/).filter((word) => word !== '');` + '\n',
  'tools/stops.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, tables: { hits: { at: { type: 'integer' } } }, map: ({ text }) => { throw new Error(text); } });\n`,
  'tools/names.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['json', 'jsonc'] }, tables: { names: { name: { type: 'text', max: 64 } } },
  map: ({ kind, tree }) => ({ names: tree.documents.flatMap(({ value }) => Object.keys(value as object).map((name) => ({ name: kind + ' ' + name }))) }) });\n`,
  // One content of two kinds: rows of its own for each.
  'data/a.json': '{"one": 1}\n',
  'data/tsconfig.json': '{"one": 1}\n',
  'docs/a.txt': 'one two three\n',
  'docs/b.txt': 'four\n',
  'docs/c.txt': '\n',
  '.env': '',
};
const STATEMENTS = [
  'SELECT path, seq, word FROM raw_words__words ORDER BY path, seq',
  'SELECT path, state, code FROM raw_words__routes ORDER BY path',
  'SELECT path, state, code FROM raw_stops__routes ORDER BY path',
  'SELECT path, variant, name FROM data_names__names ORDER BY path',
];

const dirs = queryLaneDirs();
let cache: string;
let root: string;
let cold: Did;

/** What a run answered, and what it did for it: the modules it loaded, the contents it was given rows of, and the files it reported. */
interface Did { readonly answer: unknown; readonly loaded: number; readonly mapped: number; readonly reported: number }

const NOTHING_DONE = { loaded: 0, mapped: 0, reported: 0 };

async function run(): Promise<Did> {
  const stderr = captureStderr();
  const before = readWorkCounters();
  let reported = 0;
  try {
    const { rows, findings } = await askAll(root, STATEMENTS, { watched: { ...NO_REDUCES, directory: cache, madeRows: () => { reported += 1; } } });
    const after = readWorkCounters();
    return { answer: { rows, findings }, loaded: after['map.modulesLoaded'] - before['map.modulesLoaded'], mapped: after['map.filesMapped'] - before['map.filesMapped'], reported };
  } finally {
    stderr.restore();
  }
}
/** Gives the test a copy of the store {@link cold} left, which no other test sees. */
function ownCopy(): string {
  const own = dirs.freshCache();
  cpSync(cache, own, { recursive: true });
  return own;
}
const edit = (path: string, text: string): void => {
  writeFileSync(safePath.join(root, path), text);
  resetLoadedConfigCache();
};

beforeAll(async () => {
  cache = dirs.freshCache();
  root = dirs.plantTree(TREE);
  cold = await run();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

describe('a run over a store that holds its maps\' rows', () => {
  it('answers as one with no store does', async () => {
    expect(cold).toMatchObject({ loaded: 3, mapped: 5, reported: 6 });
    expect((cold.answer as { rows: unknown[] }).rows[3]).toEqual([{ path: 'data/a.json', variant: 'json', name: 'json one' }, { path: 'data/tsconfig.json', variant: 'jsonc', name: 'jsonc one' }]);
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    expect(await run()).toEqual(cold);
  });

  // `map-loading.integration.test.ts` has every other edit.
  it('maps again only what an edit asks for; once that is taken back it compiles no map, maps no file and reports none', async () => {
    ownCopy();
    edit(WORDS, `// edited\n${TREE[WORDS]}`);
    try {
      expect(await run()).toMatchObject({ loaded: 1, mapped: 3 });
    } finally {
      edit(WORDS, TREE[WORDS]);
    }
    expect(await run()).toEqual({ ...cold, ...NOTHING_DONE });
  });

  it('files them under the runtime it is on', () => {
    const database = new DatabaseSync(storeFileIn(cache), { readOnly: true });
    try {
      expect(database.prepare("SELECT DISTINCT runtimeDigest FROM row_set_instances WHERE instance = 'map'").all()).toEqual([{ runtimeDigest: thisRuntimeDigest() }]);
    } finally {
      database.close();
    }
  });
});

describe('a credential file', () => {
  /** The store's files that hold `text` as bytes: its own directory's, the write-ahead file among them. */
  const holding = (at: string, text: string): string[] => readdirSync(dirname(storeFileIn(at))).filter((name) => readFileSync(safePath.join(dirname(storeFileIn(at)), name)).includes(text));

  it('leaves nothing of its text in the store\'s files, though its map throws it', async () => {
    const own = ownCopy();
    // Reading, so what the runs write stays in the write-ahead file.
    const reader = new DatabaseSync(storeFileIn(own));
    try {
      reader.exec('BEGIN; SELECT * FROM sqlite_schema');
      edit('.env', TOKEN);
      const first = await run();
      expect(first.loaded).toBe(1);
      expect(JSON.stringify(first.answer)).toContain('withheld');
      expect(JSON.stringify(first.answer)).not.toContain(TOKEN);
      // What this run wrote is where the search looks: its failure is there, without the text.
      expect(holding(own, 'MAP_FAILED').some((name) => name.endsWith('-wal'))).toBe(true);
      expect(holding(own, TOKEN)).toEqual([]);
    } finally {
      reader.close();
      edit('.env', TREE['.env']);
    }
  });
});

// `forgiving-store.test.ts` has each way to lose a store, and `private-store.integration.test.ts` what a run does then.
describe('a row set another run pushed out', () => {
  it('has every file mapped again, into a file of the run\'s own, and the answer is the same', async () => {
    ownCopy();
    vi.stubEnv(TEST_EVICT_ROW_SET_ENV, '1');
    expect(await run()).toMatchObject({ answer: cold.answer, mapped: cold.mapped });
  });
});
