/** Which maps and reduces some statements reach, and in what order a run takes them. */

import { describe, expect, it } from 'vitest';

import { reachOf } from '../src/projection/adopter-reach.js';
import { ownersNamedBy } from '../src/projection/statement-relations.js';

const over = (...tables: string[]): { rows: Readonly<Record<string, string>> } => ({ rows: Object.fromEntries(tables.map((table, at) => [`list_${String(at)}`, `SELECT * FROM ${table}`])) });

describe('the maps and reduces one statement names', () => {
  it('are every one whose table it names, whatever the table, and none it only aliases or quotes as text', () => {
    const sql = "SELECT x AS raw_c__t FROM raw_a__hits JOIN [Raw_B__routes] USING (path) WHERE y = 'raw_d__t'";
    expect(ownersNamedBy(sql, ['raw_a', 'raw_b', 'raw_c', 'raw_d', 'raw'])).toEqual(['raw_a', 'raw_b']);
  });
});

describe('what some statements reach', () => {
  const maps = { map_a: {}, map_b: {}, map_c: {} };
  // In config the reduces stand before what they read.
  const reduces = { sum_top: over('sum_mid__t', 'map_b__t'), sum_side: over('sum_low__t'), sum_mid: over('git_content', 'sum_low__t'), sum_low: over('map_a__t'), sum_idle: over('map_c__t') };

  it('is each map and reduce below them once, a reduce after all it reads, whatever the order of config or of the statements', () => {
    const statements = ['SELECT * FROM sum_side__t', 'SELECT * FROM sum_top__t'];
    const { maps: reachedMaps, reduces: reachedReduces } = reachOf(statements, { maps, reduces });
    expect([reachedMaps, reachedReduces]).toEqual([['map_a', 'map_b'], ['sum_low', 'sum_mid', 'sum_top', 'sum_side']]);
    expect(reachOf(statements.toReversed(), { maps, reduces }).reduces).toEqual(reachedReduces);
  });

  it('holds the statements given, then those of each reduce reached, for a run to plan from', () => {
    const { statements } = reachOf(['SELECT * FROM sum_mid__t', 'SELECT * FROM map_b__t'], { maps, reduces });
    expect(statements).toEqual(['SELECT * FROM sum_mid__t', 'SELECT * FROM map_b__t', 'SELECT * FROM map_a__t', 'SELECT * FROM git_content', 'SELECT * FROM sum_low__t']);
  });

  it('is nothing where they name none, and where config has none', () => {
    const statements = ['SELECT path FROM git_content'];
    expect([reachOf(statements, { maps, reduces }), reachOf(statements, {})]).toEqual([{ maps: [], reduces: [], statements }, { maps: [], reduces: [], statements }]);
  });
});
