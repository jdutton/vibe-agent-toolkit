/**
 * How a model's files come from a web server and reach the cache. Only the host's name is replaced: the
 * requests are real ones, to a server on 127.0.0.1.
 */

import nodeFs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { errnoError, registerScratchTmpdir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureModelFiles } from '../../src/embedding-providers/onnx-utils.js';
import { type LocalServer, startServer, stubNoProxy } from '../helpers/local-server.js';
import type { MadeRequest } from '../helpers/recording-net.js';

const net = vi.hoisted(() => ({ origin: '', idleMs: undefined as number | undefined, requests: [] as MadeRequest[] }));

vi.mock('@vibe-agent-toolkit/utils/net', async (original) => {
  const { recordingNet } = await import('../helpers/recording-net.js');
  return recordingNet(await original(), net.requests, (url, request) => {
    const body = request.body === 'discard' || net.idleMs === undefined ? request.body : { ...request.body, idleMs: net.idleMs };
    return { url: url.replace('https://huggingface.co', net.origin), request: { ...request, body } };
  });
});

const MODEL = 'some/model';
const WEIGHTS = Buffer.alloc(200_000, 'w');
const VOCAB = '[PAD]\n[UNK]\n';
const scratch = registerScratchTmpdir('vat-model-download-', { beforeEach, afterEach });

let server: LocalServer | undefined;
let stderr: string[] = [];

beforeEach(() => {
  net.idleMs = undefined;
  net.requests.length = 0;
  stubNoProxy();
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await server?.close();
  server = undefined;
});

/** Serve the weights as `answer` does, and the vocabulary as it is. */
async function serveWeights(answer: Parameters<typeof startServer>[0]): Promise<LocalServer> {
  server = await startServer((asked, response) => {
    if (asked.url?.endsWith('/vocab.txt') === true) response.end(VOCAB);
    else answer(asked, response);
  });
  net.origin = server.origin;
  return server;
}

const download = async (): Promise<{ modelPath: string; vocabPath: string }> => await ensureModelFiles(MODEL, scratch(), true);
/** The names of what is in the model's own directory. */
const kept = (): string[] => nodeFs.readdirSync(safePath.join(scratch(), 'some_model'));

describe('a model download', () => {
  it('is asked for with every limit stated, and none on how long a body that keeps coming may take', async () => {
    const { asked } = await serveWeights((_asked, response) => response.end(WEIGHTS));

    const { modelPath, vocabPath } = await download();

    expect(nodeFs.readFileSync(modelPath).equals(WEIGHTS)).toBe(true);
    expect(nodeFs.readFileSync(vocabPath, 'utf8')).toBe(VOCAB);
    expect(asked.map(({ method, url }) => [method, url])).toEqual([
      ['GET', '/some/model/resolve/main/onnx/model_quantized.onnx'],
      ['GET', '/some/model/resolve/main/vocab.txt'],
    ]);
    expect(net.requests[0]).toMatchObject({
      purpose: 'modelDownload',
      request: { maxRedirects: 5, connectTimeoutMs: 10_000, responseTimeoutMs: 30_000, body: { maxBytes: 2_147_483_648, idleMs: 60_000, totalMs: null } },
    });
  });

  it('follows a redirect to where the weights are kept', async () => {
    await serveWeights(({ url }, response) => {
      if (url === '/kept') response.end(WEIGHTS);
      else response.writeHead(302, { location: '/kept' }).end();
    });
    const { modelPath } = await download();
    expect(nodeFs.readFileSync(modelPath).equals(WEIGHTS)).toBe(true);
  });

  it('keeps nothing of a body that stops coming', async () => {
    net.idleMs = 20;
    await serveWeights((_asked, response) => response.write(WEIGHTS));
    await expect(download()).rejects.toMatchObject({ code: 'NET_TIMEOUT' });
    expect(kept()).toEqual([]);
  });

  it('keeps nothing of a body that ends before its declared length', async () => {
    await serveWeights((_asked, response) => {
      response.writeHead(200, { 'content-length': String(WEIGHTS.length + 1) });
      response.write(WEIGHTS, () => response.destroy());
    });
    await expect(download()).rejects.toMatchObject({ code: 'NET_FAILED' });
    expect(kept()).toEqual([]);
  });

  it('takes a body whose pieces come one at a time', async () => {
    await serveWeights((_asked, response) => {
      const send = (at: number): void => {
        if (at === WEIGHTS.length) response.end();
        else response.write(WEIGHTS.subarray(at, at + 50_000), () => setTimeout(send, 5, at + 50_000));
      };
      send(0);
    });
    const { modelPath } = await download();
    expect(nodeFs.readFileSync(modelPath).equals(WEIGHTS)).toBe(true);
  });

  it('names the file and the status it was refused with', async () => {
    await serveWeights((_asked, response) => response.writeHead(404).end('no such model'));
    await expect(download()).rejects.toThrow('Failed to download https://huggingface.co/some/model/resolve/main/onnx/model_quantized.onnx: 404');
    expect(kept()).toEqual([]);
  });
});

describe('a model that cannot be written whole', () => {
  /** The disk fills up part way through the next write. */
  const fillTheDisk = (): void => {
    vi.spyOn(nodeFs.promises, 'writeFile').mockImplementationOnce(async (path) => {
      nodeFs.writeFileSync(path as string, 'part');
      throw errnoError('ENOSPC', 'write', path as string);
    });
  };

  it('leaves no part of it behind', async () => {
    await serveWeights((_asked, response) => response.end(WEIGHTS));
    fillTheDisk();
    await expect(download()).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(kept()).toEqual([]);
  });

  it('says what it left when that cannot be removed either', async () => {
    await serveWeights((_asked, response) => response.end(WEIGHTS));
    fillTheDisk();
    vi.spyOn(nodeFs.promises, 'unlink').mockRejectedValueOnce(errnoError('EACCES', 'unlink', 'it'));
    await expect(download()).rejects.toMatchObject({ code: 'ENOSPC' });
    const [left] = kept();
    expect(left).toMatch(/\.part$/u);
    expect(stderr.join('')).toContain(safePath.join(scratch(), 'some_model', left ?? ''));
  });
});
