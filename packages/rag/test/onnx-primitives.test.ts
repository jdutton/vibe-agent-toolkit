import { readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { expect, it } from 'vitest';

const SOURCE = safePath.join(import.meta.dirname, '../src');

// A type of the library's in another file is one of its live objects about to be used there.
it('no other file imports onnxruntime-web, not even its types', () => {
  const importing = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && /(?:from|import\(?)\s*'onnxruntime-web/u.test(readFileSync(safePath.join(SOURCE, file), 'utf8')));
  expect(importing).toEqual(['onnx-primitives.ts']);
});
