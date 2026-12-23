/**
 * Logger utility for CLI - writes only to stderr
 * stdout is reserved for structured YAML/JSON output
 */

import { hideTypedUrlSecrets, typedUrls } from './typed-urls.js';

export interface Logger {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
  debug: (message: string) => void;
}

export interface LoggerOptions {
  debug?: boolean;
}

/**
 * Write a line without the secrets of the URLs on the command line, which any message may quote as
 * the path one resolved to. With none typed the text is VAT's or the project's, and stays as it is.
 */
function writeLine(line: string): void {
  process.stderr.write(`${typedUrls().length === 0 ? line : hideTypedUrlSecrets(line)}\n`);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const debug = options.debug ?? false;

  return {
    info: writeLine,
    warn: writeLine,
    error: writeLine,
    debug: (message: string) => {
      if (debug) writeLine(`[DEBUG] ${message}`);
    },
  };
}
