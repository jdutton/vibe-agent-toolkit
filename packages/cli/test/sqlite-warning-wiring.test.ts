/**
 * The CLI loads the SQLite backend with the filter for `node:sqlite`'s load warning installed, and takes
 * it off again. The filter itself is tested in utils.
 */
import type { QueryProjection } from '@vibe-agent-toolkit/resources';
import { describe, expect, it, vi } from 'vitest';

/**
 * Stands in for `@vibe-agent-toolkit/projection-sqlite`, whose import of
 * `node:sqlite` is what emits the warning — at MODULE EVALUATION, which is the
 * moment `loadBackend()` has to have the filter installed for.
 *
 * The control warning alongside it is what keeps the wiring test below from
 * being vacuous: it proves the emitter was reachable and the module really
 * evaluated, so "nothing was printed" cannot pass because nothing ran.
 */
vi.mock('@vibe-agent-toolkit/projection-sqlite', () => {
  const sqlite = new Error('SQLite is an experimental feature and might change at any time');
  sqlite.name = 'ExperimentalWarning';
  const control = new Error('a control warning the filter must not swallow');
  control.name = 'ExperimentalWarning';

  process.emitWarning(sqlite);
  process.emitWarning(control);

  return {
    hydrateRunDatabase: (): unknown => ({ close: (): void => undefined }),
  };
});

describe('the query lane installs the filter where the backend loads', () => {
  it("swallows node:sqlite's load warning and restores the emitter afterwards", async () => {
    const emitted: unknown[] = [];
    const spy = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(((warning: unknown): void => {
        emitted.push(warning);
      }) as typeof process.emitWarning);

    try {
      const { hydrateRunDatabase } = await import('../src/utils/projection-store.js');
      // The mocked backend ignores the projection; only the load matters here.
      await hydrateRunDatabase({ projection: { roots: [{ id: 'root' }] } as unknown as QueryProjection, blobReferences: { rows: [] }, rowSets: new Map() }, { relations: [] });

      // Not vacuous: the control warning proves the spy was reachable and the
      // module really evaluated. An empty `emitted` would pass a "nothing was
      // printed" assertion for the wrong reason.
      expect(emitted).toHaveLength(1);
      expect((emitted[0] as Error).message).toContain('a control warning');

      // "Restored immediately afterwards" is a claim `projection-store.ts` makes
      // in prose; this is the only thing checking it.
      expect(process.emitWarning).toBe(spy);
    } finally {
      spy.mockRestore();
    }
  });
});
