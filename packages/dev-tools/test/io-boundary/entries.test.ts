/**
 * The two entry lists against planted uses, and the generator that seeds the temporary one.
 * The real tree is held by the integration tier.
 */

import { describe, expect, it } from 'vitest';

import { type EntryInputs, entryFindings, parseTemporary, type PermanentEntry } from '../../src/io-boundary/entries.js';
import { seedTemporary, type SeedInputs } from '../../src/io-boundary/generate.js';
import type { Use } from '../../src/io-boundary/scan.js';

const FILE = 'packages/cli/src/a.ts';
const OTHER = 'packages/rag/src/b.ts';
const IO_FILE = 'packages/utils/src/io/fs/text-file.ts';
const HOOKS = 'packages/cli/src/hooks.ts';
const READ = 'node:fs#readFileSync';
const WRITE = 'node:fs#writeFileSync';
const HEADING = 'Process-wide hooks (permanent exception)';
const DEBT = `# Debt\n\n### Two web caches\n\n### ${HEADING}\n- **Where:** hooks.ts\n`;

function use(file: string, member: string, kind: Use['kind'] = 'builtin'): Use {
  return { file, kind, member, line: 7 };
}

const PERMANENT: PermanentEntry = { file: HOOKS, kind: 'process', member: 'kill', reason: 'planted', debt: HEADING };

/** Two temporary uses and a permanent one, all listed: no finding. */
const CLEAN: EntryInputs = {
  uses: [use(FILE, READ), use(FILE, WRITE), use(HOOKS, 'kill', 'process')],
  temporary: { [FILE]: [`builtin ${READ}`, `builtin ${WRITE}`] },
  ceilings: { cli: 2, rag: 0 },
  permanent: [PERMANENT],
  debt: DEBT,
};

/** What `change` alone makes {@link entryFindings} say. */
function findings(change: Partial<EntryInputs>): string[] {
  return entryFindings({ ...CLEAN, ...change });
}

describe('entryFindings', () => {
  it('has nothing to say when both lists match the uses', () => {
    expect(entryFindings(CLEAN)).toEqual([]);
  });

  it('red: a scan that found nothing', () => {
    expect(findings({ uses: [], temporary: {}, ceilings: {}, permanent: [], debt: '' })).toEqual([
      'io-boundary: the scan found no use, so nothing was checked; pass the scan of the real sources',
    ]);
  });

  it('red: a use with no entry', () => {
    expect(findings({ uses: [...CLEAN.uses, use(OTHER, READ)] })).toEqual([
      `${OTHER}:7: uses 'builtin ${READ}' and has no entry; do it through @vibe-agent-toolkit/utils/io instead`,
    ]);
  });

  it.each([
    ['another member of a listed file', use(FILE, 'node:fs#rmSync')],
    ['the listed member in another kind', use(FILE, READ, 'package')],
    ['the permanent member in another file', use(FILE, 'kill', 'process')],
  ])('red: an entry covers its own file, kind and member only: %s', (_case, planted) => {
    expect(findings({ uses: [...CLEAN.uses, planted] })).toEqual([expect.stringContaining(`uses '${planted.kind} ${planted.member}' and has no entry`)]);
  });

  it('red: a temporary entry whose use is gone', () => {
    expect(findings({ uses: CLEAN.uses.filter((each) => each.member !== WRITE) })).toEqual([
      `${FILE}: the temporary entry 'builtin ${WRITE}' matches no use; delete it and lower the ceiling of 'cli'`,
    ]);
  });

  it('red: a permanent entry whose use is gone', () => {
    expect(findings({ uses: CLEAN.uses.filter((each) => each.file !== HOOKS) })).toEqual([
      `${HOOKS}: the permanent entry 'process kill' matches no use; delete it from permanent.ts`,
    ]);
  });

  it.each([
    ['both lists', { temporary: { ...CLEAN.temporary, [HOOKS]: ['process kill'] }, ceilings: { cli: 3 } }, HOOKS, 'process kill'],
    ['one temporary list twice', { temporary: { [FILE]: [`builtin ${READ}`, `builtin ${READ}`, `builtin ${WRITE}`] }, ceilings: { cli: 3 } }, FILE, `builtin ${READ}`],
    ['the permanent list twice', { permanent: [PERMANENT, PERMANENT] }, HOOKS, 'process kill'],
  ])('red: one use with two entries: %s', (_case, change, file, label) => {
    expect(findings(change)).toEqual([`${file}: '${label}' has more than one entry; keep one`]);
  });

  it('red: more temporary entries than the ceiling', () => {
    expect(findings({ ceilings: { cli: 1 } })).toEqual([
      "cli: 2 temporary entries, above its ceiling of 1; do the new I/O through @vibe-agent-toolkit/utils/io, the ceiling is not raised",
    ]);
  });

  it('red: fewer temporary entries than the ceiling', () => {
    expect(findings({ ceilings: { cli: 3 } })).toEqual([
      'cli: 2 temporary entries, below its ceiling of 3; lower the ceiling to 2 in temporary-entries.generated.ts',
    ]);
  });

  it('red: a ceiling left behind by a package with no entries', () => {
    expect(findings({ ceilings: { cli: 2, rag: 1 } })).toEqual([expect.stringContaining('rag: 0 temporary entries, below its ceiling of 1')]);
  });

  it('red: entries of a package with no ceiling', () => {
    expect(findings({ ceilings: {} })).toEqual([expect.stringContaining('cli: 2 temporary entries, above its ceiling of 0')]);
  });

  const inIo = `${IO_FILE}: 'builtin ${READ}' is inside the io module, which takes no temporary entry; call it from the area's primitives.ts`;

  it('red: a use inside the io module', () => {
    expect(findings({ uses: [...CLEAN.uses, use(IO_FILE, READ)] })).toEqual([inIo]);
  });

  it('red: a temporary entry does not excuse a use inside the io module', () => {
    const temporary = { ...CLEAN.temporary, [IO_FILE]: [`builtin ${READ}`] };
    expect(findings({ uses: [...CLEAN.uses, use(IO_FILE, READ)], temporary, ceilings: { cli: 2, utils: 1 } })).toEqual([inIo]);
  });

  it('a permanent entry covers a use inside the io module', () => {
    const permanent = [PERMANENT, { ...PERMANENT, file: IO_FILE, kind: 'value', member: 'globalThis' } as const];
    expect(findings({ uses: [...CLEAN.uses, use(IO_FILE, 'globalThis', 'value')], permanent })).toEqual([]);
  });

  it.each([
    ['missing', 'No such heading (permanent exception)'],
    ['there, but not of a permanent exception', 'Two web caches'],
  ])('red: a permanent entry whose heading is %s', (_case, debt) => {
    const permanent = [PERMANENT, { ...PERMANENT, member: 'chdir', debt }];
    expect(findings({ uses: [...CLEAN.uses, use(HOOKS, 'chdir', 'process')], permanent })).toEqual([
      `${HOOKS}: the permanent entry 'process chdir' names '${debt}', which is no "(permanent exception)" heading of docs/contributing/debt.md`,
    ]);
  });

  it('red: a permanent exception heading with no entry', () => {
    expect(findings({ debt: `${DEBT}\n### Orphan (permanent exception)\r\n` })).toEqual([
      "docs/contributing/debt.md: the heading 'Orphan (permanent exception)' has no entry in permanent.ts; delete it, or list what it excuses",
    ]);
  });
});

const SEED: SeedInputs = {
  uses: [use(OTHER, READ), use(FILE, WRITE), use(HOOKS, 'kill', 'process'), use(FILE, READ)],
  permanent: [PERMANENT],
  packages: ['rag', 'cli', 'utils'],
  previous: undefined,
  reseed: false,
};

/** What a seed that must succeed gives. */
function seeded(change: Partial<SeedInputs> = {}): Extract<ReturnType<typeof seedTemporary>, { text: string }> {
  const result = seedTemporary({ ...SEED, ...change });
  if (!('text' in result)) throw new Error(result.refusal);
  return result;
}

describe('parseTemporary', () => {
  it('reads each file with the uses under it', () => {
    expect(parseTemporary(`\n${FILE}\n  builtin ${READ}\n  process cwd\n${OTHER}\n  global fetch\n`)).toEqual({
      [FILE]: [`builtin ${READ}`, 'process cwd'],
      [OTHER]: ['global fetch'],
    });
  });

  it.each([
    ['a use before any file', '  process cwd\n', 1],
    ['a file listed twice', `${FILE}\n  process cwd\n${FILE}\n  global fetch\n`, 3],
    ['a file with no use left', `${FILE}\n${OTHER}\n  process cwd\n`, 2],
    ['a last file with no use left', `${FILE}\n`, 2],
    ['a use with no member', `${FILE}\n  process cwd\n  process\n`, 3],
    ['a use indented by a tab', `${FILE}\n  process cwd\n\tprocess kill\n`, 3],
  ])('refuses %s, naming the line', (_case, text, line) => {
    expect(() => parseTemporary(text)).toThrow(`temporary entries, line ${String(line)}: `);
  });
});

describe('seedTemporary', () => {
  it('lists every use with no permanent entry, and one ceiling per published package', () => {
    const { temporary, ceilings } = seeded();
    expect(temporary).toEqual({ [FILE]: [`builtin ${READ}`, `builtin ${WRITE}`], [OTHER]: [`builtin ${READ}`] });
    expect(ceilings).toEqual({ cli: 2, rag: 1, utils: 0 });
    expect(entryFindings({ uses: SEED.uses, temporary, ceilings, permanent: SEED.permanent, debt: DEBT })).toEqual([]);
  });

  it('writes the same bytes whatever order the uses and packages come in', () => {
    const { text } = seeded();
    expect(seeded({ uses: SEED.uses.toReversed(), packages: SEED.packages.toReversed() }).text).toBe(text);
    expect(text.indexOf(FILE)).toBeLessThan(text.indexOf(OTHER));
    expect(text).not.toContain('\r');
  });

  it('writes a list that reads back as the entries, whatever a member is called', () => {
    const { text, temporary } = seeded({ uses: [...SEED.uses, use(FILE, 'env:`${A}\\b', 'process')] });
    const literal = text.slice(text.indexOf('parseTemporary(`') + 'parseTemporary('.length, text.lastIndexOf('`') + 1);
    const body = literal.slice(1, -1).replaceAll(/\\([`$\\])/g, '$1');
    expect(parseTemporary(body)).toEqual(temporary);
    expect(literal).toContain('env:\\`\\${A}\\\\b');
  });

  it('refuses to replace a seed without --reseed', () => {
    const { temporary, ceilings } = seeded();
    const previous = { temporary, ceilings };
    expect(seedTemporary({ ...SEED, previous })).toEqual({ refusal: expect.stringContaining('--reseed') });
    expect(seeded({ previous, reseed: true }).report).toEqual([]);
  });

  it('says which ceilings a re-seed raises and lowers, and which entries it adds and removes', () => {
    const { temporary, ceilings } = seeded();
    const uses = [use(FILE, READ), use(OTHER, READ), use(OTHER, WRITE), use(HOOKS, 'kill', 'process')];
    expect(seeded({ uses, previous: { temporary, ceilings }, reseed: true }).report).toEqual([
      `removed: ${FILE} builtin ${WRITE}`,
      `ADDED: ${OTHER} builtin ${WRITE}`,
      'ceiling lowered: cli 2 -> 1',
      'CEILING RAISED: rag 1 -> 2',
    ]);
  });

  it('names an added entry even when the ceiling stays where it was', () => {
    const { temporary, ceilings } = seeded();
    const uses = [use(FILE, READ), use(FILE, 'node:fs#rmSync'), use(OTHER, READ), use(HOOKS, 'kill', 'process')];
    expect(seeded({ uses, previous: { temporary, ceilings }, reseed: true }).report).toEqual([
      `removed: ${FILE} builtin ${WRITE}`,
      `ADDED: ${FILE} builtin node:fs#rmSync`,
    ]);
  });

  it('refuses to list a use inside the io module', () => {
    expect(seedTemporary({ ...SEED, uses: [...SEED.uses, use(IO_FILE, READ)] })).toEqual({ refusal: expect.stringContaining(IO_FILE) });
  });

  it('refuses a scan that found nothing', () => {
    expect(seedTemporary({ ...SEED, uses: [] })).toEqual({ refusal: expect.stringContaining('found no use') });
  });
});
