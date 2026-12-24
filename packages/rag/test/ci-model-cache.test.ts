import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { modelCacheDirectory } from '@vibe-agent-toolkit/utils/io';
import { expect, it } from 'vitest';

import { DEFAULT_ONNX_MODEL, DEFAULT_ONNX_QUANTIZED, onnxModelFiles } from '../src/embedding-providers/onnx-utils.js';

const ACTION = safePath.join(import.meta.dirname, '../../../.github/actions/embedding-model/action.yml');

// A key that named another model would be hit for ever and never hold the one the suites load.
it('CI keeps the model the suites load, where they load it from', () => {
  const action = readFileSync(ACTION, 'utf8');
  const { modelPath } = onnxModelFiles(DEFAULT_ONNX_MODEL, modelCacheDirectory(), DEFAULT_ONNX_QUANTIZED);
  const weights = basename(modelPath, '.onnx');
  const directory = basename(dirname(modelPath));
  expect(action).toContain(`key: embedding-model-\${{ runner.os }}-${directory}-main-${weights}\n`);
  expect(action.match(/path: (.*)/gu)).toEqual(Array.from({ length: 2 }, () => `path: ~/.cache/${basename(modelCacheDirectory())}`));
});
