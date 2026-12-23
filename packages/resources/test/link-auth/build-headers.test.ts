import { describe, expect, it } from 'vitest';

import { buildHeaders } from '../../src/link-auth/build-headers.js';
import { TemplateMissingVarError } from '../../src/link-auth/template.js';
import { UnknownTransformError } from '../../src/link-auth/transforms.js';

const BEARER_TOKEN_TEMPLATE = 'Bearer ${token}';
const GITHUB_ACCEPT = 'application/vnd.github+json';

describe('buildHeaders', () => {
  it('renders a single ${token} header (the GitHub/SharePoint macro shape)', () => {
    const result = buildHeaders({ Authorization: BEARER_TOKEN_TEMPLATE }, { token: 'abc' });
    expect(result).toEqual({ Authorization: 'Bearer abc' });
  });

  it('renders multiple headers from one context', () => {
    const result = buildHeaders(
      {
        Authorization: BEARER_TOKEN_TEMPLATE,
        Accept: GITHUB_ACCEPT,
      },
      { token: 'abc' },
    );
    expect(result).toEqual({
      Authorization: 'Bearer abc',
      Accept: GITHUB_ACCEPT,
    });
  });

  it('renders a header template that references a regex capture', () => {
    const result = buildHeaders({ 'X-Owner': '${owner}' }, { owner: 'acme', token: 'unused' });
    expect(result).toEqual({ 'X-Owner': 'acme' });
  });

  it('returns an empty object for an empty templates map', () => {
    expect(buildHeaders({}, { token: 'abc' })).toEqual({});
  });

  it('propagates TemplateMissingVarError when a template references a missing context key', () => {
    expect(() => buildHeaders({ Authorization: BEARER_TOKEN_TEMPLATE }, {})).toThrow(
      TemplateMissingVarError,
    );
  });

  it('propagates UnknownTransformError from a header template', () => {
    expect(() => buildHeaders({ X: '${eval(x)}' }, { x: 'y' })).toThrow(UnknownTransformError);
  });

  it('renders literal-only header values unchanged (no ${...} substitution needed)', () => {
    const result = buildHeaders({ Accept: 'application/json' }, {});
    expect(result).toEqual({ Accept: 'application/json' });
  });

  // A YAML block scalar ends in a newline, which HTTP refuses in a header value.
  it('drops whitespace around a rendered value and keeps it inside', () => {
    expect(buildHeaders({ Authorization: ' Bearer ${token}\n' }, { token: 'a b' })).toEqual({ Authorization: 'Bearer a b' });
  });
});
