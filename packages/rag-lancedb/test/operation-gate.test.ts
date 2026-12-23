import { setImmediate as turn } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import { OperationGate } from '../src/operation-gate.js';

const FROM_INSIDE = /from inside an operation of the same provider/;

/** A gate, what ran through it in order, and an operation that logs its start and end around `body`. */
function loggedGate() {
  const log: string[] = [];
  const logged = (name: string, body: () => unknown = () => undefined) => async (): Promise<void> => {
    log.push(`${name} starts`);
    await body();
    log.push(`${name} ends`);
  };
  return { gate: new OperationGate(), log, logged };
}

describe('OperationGate', () => {
  it('two exclusive operations called during a run both wait for it, and run in turn', async () => {
    const { gate, log, logged } = loggedGate();
    const held = Promise.withResolvers<void>();

    const all = [
      gate.shared('index', logged('index', () => held.promise)),
      gate.exclusive('close', logged('close', turn)),
      gate.exclusive('clear', logged('clear', turn)),
    ];
    await turn();
    expect(log).toEqual(['index starts']);

    held.resolve();
    await Promise.all(all);
    expect(log).toEqual(['index starts', 'index ends', 'close starts', 'close ends', 'clear starts', 'clear ends']);
  });

  it('an exclusive operation waits for what a run started, after it was called, without awaiting it', async () => {
    const { gate, log, logged } = loggedGate();
    const calledClose = Promise.withResolvers<void>();
    const heldRead = Promise.withResolvers<void>();
    const reads: Promise<void>[] = [];

    const index = gate.shared('index', logged('index', async () => {
      await calledClose.promise;
      reads.push(gate.shared('read', logged('read', () => heldRead.promise)));
    }));
    const close = gate.exclusive('close', logged('close'));
    await turn();
    calledClose.resolve();
    await index;
    await turn();
    expect(log).toEqual(['index starts', 'read starts', 'index ends']);

    heldRead.resolve();
    await Promise.all([close, ...reads]);
    expect(log.slice(3)).toEqual(['read ends', 'close starts', 'close ends']);
  });

  it('work a finished operation left behind may call an exclusive one', async () => {
    const { gate, log, logged } = loggedGate();
    const later = Promise.withResolvers<void>();
    const left: Promise<void>[] = [];

    await gate.shared('index', async () => {
      left.push((async () => {
        await later.promise;
        await gate.exclusive('close', logged('close'));
      })());
    });
    later.resolve();
    await Promise.all(left);

    expect(log).toEqual(['close starts', 'close ends']);
  });

  it('an exclusive operation refuses every call made from inside it, then lets others through', async () => {
    const { gate, log, logged } = loggedGate();

    await gate.exclusive('close', async () => {
      await expect(gate.shared('getStats', logged('getStats'))).rejects.toThrow(FROM_INSIDE);
      await expect(gate.exclusive('clear', logged('clear'))).rejects.toThrow(FROM_INSIDE);
    });
    await gate.shared('query', logged('query'));

    expect(log).toEqual(['query starts', 'query ends']);
  });
});
