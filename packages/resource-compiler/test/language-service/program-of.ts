import ts from 'typescript';

/** A program of the one file `fileName`, which reads nothing else. */
export function programOf(fileName: string, code: string): ts.Program {
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2024, true);
  const host = { ...ts.createCompilerHost({}), getSourceFile: (name: string) => (name === fileName ? sourceFile : undefined), fileExists: () => false };
  return ts.createProgram([fileName], { noLib: true, types: [] }, host);
}
