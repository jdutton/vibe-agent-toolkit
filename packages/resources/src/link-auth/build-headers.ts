/**
 * Render auth-header templates. Each value is rendered against a context that carries `${token}`
 * plus the captures and vars of the rewrite step, so every rendered value is a secret, whatever its
 * header is called.
 *
 * Nothing here masks one. Rendered values go to `@vibe-agent-toolkit/utils/net` and nowhere else,
 * and its errors are written without them.
 */

import { renderTemplate } from './template.js';

/**
 * Render a map of header templates into a map of concrete header values, without the whitespace
 * around each: HTTP gives it no meaning, and refuses the newline a YAML block scalar ends in.
 *
 * @throws {TemplateMissingVarError} if a header template references an
 *   unknown context key
 * @throws {TemplateSyntaxError} from a malformed template expression
 * @throws {UnknownTransformError} from a template calling an unknown transform
 */
export function buildHeaders(
  templates: Record<string, string>,
  context: Record<string, string>,
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  for (const [name, template] of Object.entries(templates)) {
    headers[name] = renderTemplate(template, context).trim();
  }
  return headers;
}
