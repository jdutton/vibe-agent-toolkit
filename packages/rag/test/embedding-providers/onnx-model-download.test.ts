/**
 * Unit Tests for ONNX model-file publication.
 *
 * These pin how a downloaded model file reaches its cache path, not what it
 * contains. The cache path is shared by every process on the machine and is
 * guarded only by existence, so N concurrent first-users all download and all
 * publish to the same path. Publishing with a plain `writeFile` opens that path
 * with `O_TRUNC` and then writes ~23MB across many syscalls, which leaves a
 * window in which another process reading the same path gets a truncated file.
 * That is what reddened CI as `Failed to load model because protobuf parsing
 * failed` in one test file while a sibling file loading the same path passed.
 *
 * The contract pinned here: a download is published atomically (write a sibling
 * temp, then rename). What a server can do to the body is
 * `onnx-model-download.integration.test.ts`.
 */

import nodeFs from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import type * as Utils from '@vibe-agent-toolkit/utils/io';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { fetch } from '@vibe-agent-toolkit/utils/net';
import { errnoError, installFaultFs, removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureModelFiles, onnxModelFiles } from '../../src/embedding-providers/onnx-utils.js';


const fsCalls = vi.hoisted(() => ({
  renamePairs: [] as { from: string; to: string }[],
  /** Why each call was made. */
  purposes: new Set<string>(),
  /** Runs in place of the next rename. */
  insteadOfRename: undefined as ((to: string) => Promise<void>) | undefined,
  /** VAT's own cache directory, for these tests. */
  ownCache: '',
}));

vi.mock(import('@vibe-agent-toolkit/utils/net'), async (original) => ({ ...(await original()), fetch: vi.fn() }));

// The publish is `renameFileAtomicAs` (the one file rename, with its Windows retry): recorded at that seam.
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const actual = await importOriginal<typeof Utils>();
  return {
    ...actual,
    modelCacheDirectory: () => fsCalls.ownCache,
    outside: {
      ...actual.outside,
      mkdir: (...asked: Parameters<typeof actual.outside.mkdir>) => {
        fsCalls.purposes.add(asked[0]);
        return actual.outside.mkdir(...asked);
      },
      writeFile: (...asked: Parameters<typeof actual.outside.writeFile>) => {
        fsCalls.purposes.add(asked[0]);
        return actual.outside.writeFile(...asked);
      },
      unlink: (...asked: Parameters<typeof actual.outside.unlink>) => {
        fsCalls.purposes.add(asked[0]);
        return actual.outside.unlink(...asked);
      },
    },
    renameFileAtomicAs: async (...asked: Parameters<typeof actual.renameFileAtomicAs>) => {
      const [purpose, from, to] = asked;
      fsCalls.purposes.add(purpose);
      fsCalls.renamePairs.push({ from, to });
      const instead = fsCalls.insteadOfRename;
      fsCalls.insteadOfRename = undefined;
      await (instead === undefined ? actual.renameFileAtomicAs(...asked) : instead(to));
    },
  };
});

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const MODEL_FILE = 'model_quantized.onnx';

/** A body big enough that publishing it takes more than a single write syscall. */
const MODEL_BODY = Buffer.alloc(256 * 1024, 0x41);
const VOCAB_BODY = Buffer.from('[PAD]\n[UNK]\n[CLS]\n[SEP]\n');

/** Serve the model and vocab URLs. */
function serveModel(): typeof fetch {
  return vi.mocked(fetch).mockImplementation(async (_purpose, url) => ({
    status: 200,
    headers: {},
    forwarded: false,
    body: new Uint8Array(url.endsWith('vocab.txt') ? VOCAB_BODY : MODEL_BODY),
  }));
}

describe('ensureModelFiles publication', () => {
  let cacheDir: string;

  beforeEach(async () => {
    vi.mocked(fetch).mockReset();
    fsCalls.renamePairs.length = 0;
    fsCalls.purposes.clear();
    fsCalls.insteadOfRename = undefined;
    fsCalls.ownCache = '';
    cacheDir = await mkdtemp(safePath.join(normalizedTmpdir(), 'vat-onnx-publish-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeScratchDir(cacheDir);
  });

  it('publishes the model by renaming a sibling temp, never writing the cache path in place', async () => {
    serveModel();
    const writes = vi.spyOn(nodeFs.promises, 'writeFile');

    const { modelPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);

    // The destination must never be opened for writing: a concurrent reader of
    // this exact path must see either no file or a complete one.
    const written = writes.mock.calls.map(([path]) => path);
    expect(written).not.toContain(modelPath);

    const publish = fsCalls.renamePairs.find((pair) => pair.to === modelPath);
    expect(publish).toBeDefined();
    // The temp must be a sibling, or the rename crosses a filesystem (EXDEV).
    expect(dirname(publish?.from ?? '')).toBe(dirname(modelPath));
    // ...and the temp we wrote is the one we renamed.
    expect(written).toContain(publish?.from);

    const published = await readFile(modelPath);
    expect(published.byteLength).toBe(MODEL_BODY.byteLength);
  });

  it.each([
    ['its own cache as its own state', true, 'vatState'],
    ['a cache the operator named as theirs', false, 'operatorPath'],
  ])('writes %s', async (_what, own, purpose) => {
    serveModel();
    if (own) fsCalls.ownCache = cacheDir;
    // A rename that lost to another process, so that the removal of the temp is seen too.
    fsCalls.insteadOfRename = async (to) => {
      await writeFile(to, MODEL_BODY);
      throw errnoError('EPERM', 'rename', to);
    };
    await ensureModelFiles(MODEL_ID, cacheDir, true);
    expect([...fsCalls.purposes]).toEqual([purpose]);
  });

  it('takes the copy of another process that published first, and removes its own', async () => {
    serveModel();
    fsCalls.insteadOfRename = async (to) => {
      await writeFile(to, 'theirs');
      throw errnoError('EPERM', 'rename', to);
    };
    const { modelPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);
    expect(await readFile(modelPath, 'utf8')).toBe('theirs');
    expect(await readdir(dirname(modelPath))).toHaveLength(2);
  });

  it('two downloads at once each write a temp of their own, and leave one whole model', async () => {
    serveModel();
    const [{ modelPath }] = await Promise.all([ensureModelFiles(MODEL_ID, cacheDir, true), ensureModelFiles(MODEL_ID, cacheDir, true)]);
    const temps = fsCalls.renamePairs.filter(({ to }) => to === modelPath).map(({ from }) => from);
    expect(temps).toHaveLength(2);
    expect(new Set(temps).size).toBe(2);
    expect((await readFile(modelPath)).equals(MODEL_BODY)).toBe(true);
    expect(await readdir(dirname(modelPath))).toHaveLength(2);
  });

  it('propagates a refusal to stat the cache path instead of downloading over it', async () => {
    // The cache is guarded by existence alone. A `stat` the OS refuses is not
    // "absent": answering so would start a download to a path that cannot be
    // read, and report the refusal as a write failure at the wrong step. The refusal is
    // injected on the cache path's own `lstat`: the existence probe reads the link chain
    // beneath the cache hop by hop (`link-following.ts`) before any following `stat`.
    const fetchSpy = serveModel();
    // The model directory is there, so the walk reaches the model file's own `lstat`.
    await mkdir(safePath.join(cacheDir, MODEL_ID.replaceAll('/', '_')), { recursive: true });
    const session = installFaultFs({ within: cacheDir, faults: [{ op: 'lstat', path: (path) => path.endsWith(MODEL_FILE), errno: 'EACCES', nth: 1, everyTry: true }] });
    try {
      await expect(ensureModelFiles(MODEL_ID, cacheDir, true)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      session.restore();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports download progress on stderr, never stdout — stdout is the calling command\'s document', async () => {
    // `vat rag index`/`query` publish a YAML report on stdout; a first run with no
    // cached model used to print these lines ahead of it, and the report no longer parsed.
    serveModel();
    // `console.log` is spied too: vitest intercepts it before it reaches `process.stdout.write`,
    // so a stdout spy alone would pass over the very call this test exists to catch.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await ensureModelFiles(MODEL_ID, cacheDir, true);

      expect(log).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(written).toContain('[vat-onnx] Downloading model');
      expect(written).toContain('[vat-onnx] Vocab download complete.');
    } finally {
      log.mockRestore();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('fetches nothing when the files onnxModelFiles names are cached, so a gated suite never reaches the network', async () => {
    // `onnxModelUnreachable` (test/onnx-model-gate.ts) lets a suite that embeds run offline when it
    // sees the files `onnxModelFiles` names. If the download looked anywhere else, a
    // "cached" run would download after all.
    const fetchSpy = serveModel();
    const files = onnxModelFiles(MODEL_ID, cacheDir, true);
    for (const file of [files.modelPath, files.vocabPath]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'planted');
    }

    const { modelPath, vocabPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect({ modelPath, vocabPath }).toEqual(files);
    expect(modelPath).toBe(safePath.join(cacheDir, 'Xenova_all-MiniLM-L6-v2', MODEL_FILE));
  });

  it('leaves no temp files behind after a successful download', async () => {
    serveModel();

    const { modelPath, vocabPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);

    const byName = (a: string, b: string): number => a.localeCompare(b);
    const entries = await readdir(dirname(modelPath));
    expect([...entries].sort(byName)).toEqual([MODEL_FILE, basename(vocabPath)].sort(byName));
  });
});
