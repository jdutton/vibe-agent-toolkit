import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import { bindVerbActions, loadDeferredVerbs } from '../../src/utils/verb-loaders.js';

function group(...verbs: readonly string[]): Command {
  const command = new Command('docs');
  for (const verb of verbs) command.command(verb).argument('[path]');
  return command;
}

const run = async (command: Command, ...args: readonly string[]): Promise<unknown> => command.parseAsync(args, { from: 'user' });

describe('bindVerbActions', () => {
  it('loads and runs the verb named, with what Commander passes, and loads no other', async () => {
    const action = vi.fn(async () => {});
    const other = vi.fn(async () => action);
    const docs = group('scan', 'query');
    bindVerbActions(docs, { scan: async () => action, query: other });

    await run(docs, 'scan', 'here');

    expect(action).toHaveBeenCalledWith('here', {}, docs.commands[0]);
    expect(other).not.toHaveBeenCalled();
  });

  it('rejects with what the action throws', async () => {
    const thrown = new Error('refused');
    const docs = group('scan');
    bindVerbActions(docs, { scan: async () => async () => { throw thrown; } });

    await expect(run(docs, 'scan')).rejects.toBe(thrown);
  });

  it('refuses a verb with no loader, and a loader with no verb', () => {
    const load = async () => async (): Promise<void> => {};
    expect(() => bindVerbActions(group('scan', 'query'), { scan: load })).toThrow("no loader for 'docs query'");
    expect(() => bindVerbActions(group('scan'), { scan: load, query: load })).toThrow("docs declares no verb 'query'");
  });
});

describe('loadDeferredVerbs', () => {
  it('loads every verb of a bound group, and nothing for a group that defers none', async () => {
    const load = vi.fn(async () => async () => {});
    const docs = group('scan', 'query');
    bindVerbActions(docs, { scan: load, query: load });

    await loadDeferredVerbs(docs);
    expect(load).toHaveBeenCalledTimes(2);
    await loadDeferredVerbs(group('scan'));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
