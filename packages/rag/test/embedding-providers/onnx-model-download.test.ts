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
 * temp, then rename), and a body that does not match its declared length is
 * never published at all.
 */

import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import type * as Utils from '@vibe-agent-toolkit/utils/io';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs, removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureModelFiles, onnxModelFiles } from '../../src/embedding-providers/onnx-utils.js';


const fsCalls = vi.hoisted(() => ({
  writeFilePaths: [] as string[],
  renamePairs: [] as { from: string; to: string }[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    writeFile: async (path: unknown, ...rest: unknown[]) => {
      fsCalls.writeFilePaths.push(String(path));
      return (actual.writeFile as (...a: unknown[]) => Promise<void>)(path, ...rest);
    },
  };
});

// The publish is `renameFileAtomic` (the one file rename, with its Windows retry): recorded at that seam.
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const actual = await importOriginal<typeof Utils>();
  return {
    ...actual,
    renameFileAtomic: async (from: string, to: string) => {
      fsCalls.renamePairs.push({ from, to });
      return actual.renameFileAtomic(from, to);
    },
  };
});

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const MODEL_FILE = 'model_quantized.onnx';

/** A body big enough that publishing it takes more than a single write syscall. */
const MODEL_BODY = Buffer.alloc(256 * 1024, 0x41);
const VOCAB_BODY = Buffer.from('[PAD]\n[UNK]\n[CLS]\n[SEP]\n');

/**
 * Build a `fetch` stub serving the model and vocab URLs.
 *
 * `declaredModelLength` overrides the model response's `content-length` so a
 * caller can simulate a body that arrived short (or an error page served with
 * status 200), which is the other way this cache acquires a file that cannot be
 * parsed.
 */
function stubFetch(declaredModelLength?: number): ReturnType<typeof vi.fn> {
  const stub = vi.fn(async (input: unknown) => {
    const url = String(input);
    const body = url.endsWith('vocab.txt') ? VOCAB_BODY : MODEL_BODY;
    const declared = url.endsWith('vocab.txt') ? body.byteLength : (declaredModelLength ?? body.byteLength);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: { 'content-length': String(declared) },
    });
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

describe('ensureModelFiles publication', () => {
  let cacheDir: string;

  beforeEach(async () => {
    fsCalls.writeFilePaths.length = 0;
    fsCalls.renamePairs.length = 0;
    cacheDir = await mkdtemp(safePath.join(normalizedTmpdir(), 'vat-onnx-publish-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await removeScratchDir(cacheDir);
  });

  it('publishes the model by renaming a sibling temp, never writing the cache path in place', async () => {
    stubFetch();

    const { modelPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);

    // The destination must never be opened for writing: a concurrent reader of
    // this exact path must see either no file or a complete one.
    expect(fsCalls.writeFilePaths).not.toContain(modelPath);

    const publish = fsCalls.renamePairs.find((pair) => pair.to === modelPath);
    expect(publish).toBeDefined();
    // The temp must be a sibling, or the rename crosses a filesystem (EXDEV).
    expect(dirname(publish?.from ?? '')).toBe(dirname(modelPath));
    // ...and the temp we wrote is the one we renamed.
    expect(fsCalls.writeFilePaths).toContain(publish?.from);

    const published = await readFile(modelPath);
    expect(published.byteLength).toBe(MODEL_BODY.byteLength);
  });

  it('refuses to publish a body shorter than its declared length, leaving no cache file', async () => {
    // Server declares the real 23MB-shaped length but the body arrived short —
    // exactly what produces an unparseable ONNX file that then caches forever,
    // because the existence-only guard never re-downloads it.
    stubFetch(MODEL_BODY.byteLength * 2);

    await expect(ensureModelFiles(MODEL_ID, cacheDir, true)).rejects.toThrow(/incomplete|length/i);

    const modelPath = safePath.join(cacheDir, MODEL_ID.replaceAll('/', '_'), MODEL_FILE);
    await expect(stat(modelPath)).rejects.toThrow();
  });

  it('propagates a refusal to stat the cache path instead of downloading over it', async () => {
    // The cache is guarded by existence alone. A `stat` the OS refuses is not
    // "absent": answering so would start a download to a path that cannot be
    // read, and report the refusal as a write failure at the wrong step. The refusal is
    // injected on the cache path's own `lstat`: the existence probe reads the link chain
    // beneath the cache hop by hop (`link-following.ts`) before any following `stat`.
    const fetchSpy = stubFetch();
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
    stubFetch();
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
    const fetchSpy = stubFetch();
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
    stubFetch();

    const { modelPath, vocabPath } = await ensureModelFiles(MODEL_ID, cacheDir, true);

    const byName = (a: string, b: string): number => a.localeCompare(b);
    const entries = await readdir(dirname(modelPath));
    expect([...entries].sort(byName)).toEqual([MODEL_FILE, basename(vocabPath)].sort(byName));
  });
});
