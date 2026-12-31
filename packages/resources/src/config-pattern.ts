/**
 * Compiles a regular expression that the project's own config gives as text.
 *
 * @param source - The pattern, without slashes
 * @param flags - Its flags, or the empty text
 * @returns The expression, or the engine's error when the two make none
 */
export function compileConfigPattern(source: string, flags: string): RegExp | Error {
  try {
    // eslint-disable-next-line security/detect-non-literal-regexp -- a regular expression by contract, from the project's own trusted config and never from what is scanned
    return new RegExp(source, flags);
  } catch (error) {
    return error as Error;
  }
}
