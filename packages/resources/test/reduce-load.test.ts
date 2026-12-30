/** Loading a reduce: what it declares, held to what a reduce may say. The rest of a load is one with a map's (`module-load.test.ts`). */

import { describe, expect, it } from 'vitest';

import { loadMap, loadReduce, type ReduceLoad } from '../src/modules/load-map.js';

import { answering, ENTRY, filesOf, jobsHere } from './helpers/map-modules.js';
import { reducing } from './helpers/reduce-modules.js';

const load = (source: string, parameters: Record<string, unknown> = {}): Promise<ReduceLoad> =>
  loadReduce({ files: filesOf({ [ENTRY]: source }), runJob: jobsHere() }, { module: ENTRY, parameters });
/** A sound reduce with `change`, source text, laid over what it declares. */
const declaring = (change: string): string => reducing('return { seen: [] };', `{ input: { rows: { needs: { path: { type: 'text' } } } }, tables: { seen: { n: { type: 'integer' } } }, ...{ ${change} } }`);
const refusal = (message: string): object => ({ ok: false, refusal: { code: 'CONFIG_INVALID', at: { path: ENTRY, line: null }, message: `${ENTRY}: ${message}`, thrown: null, printed: [] } });

describe('a reduce that loads', () => {
  it('gives the rows it asks for, its tables and its parameters', async () => {
    const rows = "{ needs: { typeOnly: { type: 'boolean', nullable: true }, kind: { type: 'text', oneOf: ['old', 'new'] }, name: { type: 'text', max: 4 } } }";
    expect(await load(declaring(`input: { rows: ${rows} }, tables: { seen: { path: { type: 'text', max: 9 }, variant: { type: 'integer' } } }, parameters: { most: { type: 'integer' } }`), { most: 7 })).toMatchObject({
      ok: true,
      reduce: {
        rows: { needs: { typeOnly: { type: 'boolean', nullable: true }, kind: { type: 'text', oneOf: ['old', 'new'] }, name: { type: 'text' } } },
        tables: { seen: { path: { type: 'text', max: 9 }, variant: { type: 'integer' } } },
        takes: { most: { type: 'integer' } }, parameters: { most: 7 },
      },
    });
  });
});

describe('a reduce that is refused', () => {
  it.each<readonly [string, string, string]>([
    ['its root as a column', "input: { rows: { needs: { root: { type: 'text' } } } }", '`input.rows.needs.root`: VAT runs a reduce once for each root and does not tell it which: leave `root` out here, and select it in the SQL'],
    ['kinds', "input: { kinds: ['raw'], rows: { needs: { path: { type: 'text' } } } }", '`input`: This version of VAT does not know the key `kinds`'],
    ['no rows', 'input: {}', '`input.rows`: Give a record'],
    ['no list of rows', 'input: { rows: {} }', '`input.rows`: Name a list of rows'],
    ['a list with no column', 'input: { rows: { needs: {} } }', '`input.rows.needs`: Declare a column'],
    ['a list with a name config could not bind', "input: { rows: { typeOnly: { path: { type: 'text' } } } }", '`input.rows.typeOnly`: Use only lower-case letters, digits and `_`, starting with a letter'],
    ['an unknown type to read', "input: { rows: { needs: { path: { type: 'date' } } } }", '`input.rows.needs.path.type`: Use one of `integer`, `real`, `boolean`, `text`'],
    ['a key a column to read lacks', "input: { rows: { needs: { path: { type: 'text', min: 1 } } } }", '`input.rows.needs.path`: This version of VAT does not know the key `min`'],
    ['a map beside it', 'map: () => ({})', 'This version of VAT does not know the key `map`'],
    ['no reduce', 'reduce: 1', 'It gives `defineReduce` no `reduce` function'],
    ['a column that VAT adds', "tables: { seen: { seq: { type: 'integer' } } }", '`tables.seen.seq`: VAT adds a column of this name to the row'],
    ['the root to write', "tables: { seen: { root: { type: 'integer' } } }", '`tables.seen.root`: VAT adds a column of this name to the row'],
    ['a column that lists no text', "input: { rows: { needs: { kind: { type: 'text', oneOf: [] } } } }", '`input.rows.needs.kind.oneOf`: List a text'],
    ['a listed text with a NUL', String.raw`parameters: { kind: { type: 'text', oneOf: ['a\0'] } }`, '`parameters.kind.oneOf[0]`: SQLite would change a text with a NUL or half of a surrogate pair'],
    ['a longest text below 1', "input: { rows: { needs: { kind: { type: 'text', max: -1 } } } }", '`input.rows.needs.kind.max`: Use a number from 1'],
    ['text to write with no bound', "tables: { seen: { name: { type: 'text' } } }", '`tables.seen.name`: Give text either `max` or `oneOf`'],
    ['a table called routes', "tables: { routes: { n: { type: 'integer' } } }", '`tables.routes`: VAT keeps the name `routes` for its own table of each map'],
    ['a parameter it is not given', "parameters: { most: { type: 'integer' } }", 'Config gives parameters that do not fit it: `most` is missing: it must be an integer'],
  ])('for %s', async (_what, change, problem) => {
    expect(await load(declaring(change))).toStrictEqual(refusal(problem));
  });

  it('for being a map, as a map is for being a reduce', async () => {
    expect(await load(answering('return 1;'))).toStrictEqual(refusal('It is a map, and config names it as a reduce'));
    expect(await loadMap({ files: filesOf({ [ENTRY]: declaring('') }), runJob: jobsHere() }, { module: ENTRY, parameters: {} })).toStrictEqual(refusal('It is a reduce, and config names it as a map'));
  });
});
