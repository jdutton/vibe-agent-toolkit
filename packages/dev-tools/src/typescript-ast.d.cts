import type ts = require('typescript');

/** `body` as a TypeScript AST; `file`'s extension says whether it is JavaScript. */
export declare function parse(body: string, file: string): ts.SourceFile;
/** {@link parse}, kept for the life of the process: for a fixed set of files, never for an editor. */
export declare function sourceOf(body: string, file?: string): ts.SourceFile;
export declare function isVendoredTypeScript(specifier: string, file: string): boolean;
export declare function isTypeScript(specifier: string, file: string): boolean;
export declare function nodesOf(source: ts.SourceFile): ts.Node[];
export declare function importIsTypeOnly(clause: ts.ImportClause | undefined): boolean;
export declare function loadedSpecifier(node: ts.Node): string | undefined;
export declare function valueSpecifiers(body: string, file?: string): string[];
export declare function packageNameOf(specifier: string): string;
