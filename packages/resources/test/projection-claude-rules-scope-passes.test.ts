/**
 * The rules scope runs once per closure pass, and a glob sweep over the whole file list is its cost.
 * A rule's result is kept between the passes of one run, and only while everything it was read from
 * is the same: the file list, the rule's patterns and what the tree ignores.
 */
import type * as GitModule from '@vibe-agent-toolkit/utils/git';
import { describe, expect, it, vi } from 'vitest';

import type * as ContextRulesModule from '../src/projection/claude-context-rules.js';
import { NO_GIT_MEMBERS } from '../src/projection/content-cache.js';

import { addFileWithFacts } from './helpers/claude-context-fixture.js';

const sweeps = vi.fn<(rulePath: string) => void>();
/** git's collapsed ignored listing, the seam: no repository is needed. */
const gitLsOthers = vi.fn<() => string[]>(() => []);

vi.mock('@vibe-agent-toolkit/utils/git', async (importOriginal) => ({
  ...(await importOriginal<typeof GitModule>()),
  gitLsOthers: () => gitLsOthers(),
}));

vi.mock('../src/projection/claude-context-rules.js', async (importOriginal) => {
  const original = await importOriginal<typeof ContextRulesModule>();
  return {
    ...original,
    evaluateRulePatterns: (input: Parameters<typeof original.evaluateRulePatterns>[0]) => {
      sweeps(input.rulePath);
      return original.evaluateRulePatterns(input);
    },
  };
});

const { RunContentCache } = await import('../src/projection/content-cache.js');
const { ClaudeRulesScopeContributor } = await import('../src/projection/contributors/claude-rules-scope.js');
const { ProjectionBuilder } = await import('../src/projection/projection.js');

const ROOT = '/vat-corpus/rules-scope-passes';
const RULES = ['.claude/rules/docs.md', '.claude/rules/late.md'];

/** One run: a tree with a live glob and a dead one, and its passes over a tracker that ignores `ignored`. */
function startRun(ignored: Set<string>, lateGlob = 'late/*.md') {
  const builder = new ProjectionBuilder({ root: ROOT, contentCache: new RunContentCache(NO_GIT_MEMBERS) });
  const add = (path: string, markdown: string): void =>
    addFileWithFacts(builder, { path, refs: [], markdown, deferred: false }, ROOT);
  add('docs/guide.md', '# Guide\n');
  add('.claude/rules/docs.md', '---\npaths:\n  - "docs/**"\n---\n\n# Docs\n');
  add('.claude/rules/late.md', `---\npaths:\n  - "${lateGlob}"\n---\n\n# Late\n`);
  const gitTracker = {
    isUsable: () => true,
    isIgnoredByActiveSet: (path: string) => [...ignored].some((name) => path.includes(`/${name}`)),
  } as unknown as GitModule.GitTracker;
  return { add, base: () => ({ ...builder.base(), gitTracker }) };
}

/** One pass: each rule's status, and the rules whose globs were swept for it. */
async function pass(contributor: InstanceType<typeof ClaudeRulesScopeContributor>, run: ReturnType<typeof startRun>) {
  sweeps.mockClear();
  const { claudeRulePatterns } = await contributor.contribute(run.base(), null);
  return {
    status: Object.fromEntries((claudeRulePatterns ?? []).map(({ pattern, status }) => [pattern, status])),
    swept: sweeps.mock.calls.map(([rulePath]) => rulePath),
  };
}

const FIRST = { status: { 'docs/**': 'matched', 'late/*.md': 'inert' }, swept: RULES };

describe('ClaudeRulesScopeContributor over the passes of one run', () => {
  it('sweeps nothing again on a pass that changed nothing, and answers the same', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    const run = startRun(new Set());
    expect(await pass(contributor, run)).toEqual(FIRST);
    expect(await pass(contributor, run)).toEqual({ ...FIRST, swept: [] });
  });

  it('sweeps again when a pass added a file, which makes a dead glob match', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    const run = startRun(new Set());
    await pass(contributor, run);
    run.add('late/new.md', '# New\n');
    expect(await pass(contributor, run)).toEqual({ status: { 'docs/**': 'matched', 'late/*.md': 'matched' }, swept: RULES });
  });

  it('sweeps a rule again when what it asked about is now ignored, and no other rule', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    const ignored = new Set<string>();
    const run = startRun(ignored);
    await pass(contributor, run);
    ignored.add('late');
    expect(await pass(contributor, run)).toEqual({ status: { 'docs/**': 'matched', 'late/*.md': 'gitignored' }, swept: ['.claude/rules/late.md'] });
  });

  it('sweeps a rule again when the ignored listing changed under it', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    const run = startRun(new Set());
    await pass(contributor, run);
    gitLsOthers.mockReturnValueOnce(['late/draft.md']);
    expect(await pass(contributor, run)).toEqual({ status: { 'docs/**': 'matched', 'late/*.md': 'gitignored' }, swept: ['.claude/rules/late.md'] });
  });

  it('sweeps a rule again when its patterns are not the ones swept', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    const run = startRun(new Set());
    await pass(contributor, run);
    const { identities } = run.base();
    const edited = startRun(new Set(), 'docs/*.md');
    expect(await pass(contributor, { ...edited, base: () => ({ ...edited.base(), identities }) })).toEqual({
      status: { 'docs/**': 'matched', 'docs/*.md': 'matched' },
      swept: ['.claude/rules/late.md'],
    });
  });

  it('keeps nothing for another run, though its tree is the same', async () => {
    const contributor = new ClaudeRulesScopeContributor();
    await pass(contributor, startRun(new Set()));
    expect(await pass(contributor, startRun(new Set()))).toEqual(FIRST);
  });
});
