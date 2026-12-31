/**
 * Made-up text for a file on the credentials list, and the search for any piece of it. Each piece
 * starts with one prefix, so a search finds a piece whatever shape a lane stored it in.
 */

import { readFileSync } from 'node:fs';

import { filesUnder } from './projection-store-probe.js';

/** The text of one listed file, in every shape a lane stores a piece of: each piece carries its own marker. */
export function tellingText(marker: string): string {
  return [
    '---', `pw: ${marker}Front`, 'paths:', `  - ${marker}Rule/**`, '---', `# ${marker}Head`, '',
    `[${marker}Text](https://h.example/${marker}Href) [x][${marker}Label]`, '', `KEY=keys/${marker}Path.pem`, `PW=x$${marker}Dollar`,
    `@${marker}At.md`, `DB=postgres://u:${marker}Login@h.example/db.sql`, `run scripts/${marker}Tool.sh`, '',
    // What a check of a skill's words quotes: a tool named without its server, and a command that is not portable.
    `mcp__h__${marker}Call then \`${marker}Call\``, `timeout 5 ${marker}Command`, '',
  ].join('\n');
}

/** Each distinct piece starting with `prefix`, whatever its case, in the bytes of every file under `dirs` and in `outputs`, and where it was. */
export function piecesOf(prefix: string, dirs: readonly string[], outputs: readonly string[]): Array<{ piece: string; where: string }> {
  const texts = [
    ...dirs.flatMap((dir) => filesUnder(dir)).map((file) => ({ where: file, text: readFileSync(file).toString('latin1') })),
    ...outputs.map((text, index) => ({ where: `output ${String(index)}`, text })),
  ];
  return texts.flatMap(({ where, text }) => {
    const found = new Set<string>();
    const lower = text.toLowerCase();
    for (let at = lower.indexOf(prefix.toLowerCase()); at !== -1; at = lower.indexOf(prefix.toLowerCase(), at + 1)) {
      found.add(/^\w*/.exec(text.slice(at, at + 200))?.[0] ?? '');
    }
    return [...found].map((piece) => ({ piece, where }));
  });
}
