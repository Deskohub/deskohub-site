import { dirname } from "node:path";
import { transformSync } from "oxc-transform-react";
import ts from "typescript";

export async function importCompiledComponent<T>(filename: string): Promise<T> {
  // Match Next's reactCompiler: true defaults. Oxc is a different port.
  // The Workspace browser guard runs against the Turbopack preview build.
  const result = transformSync(filename, await Bun.file(filename).text(), {
    reactCompiler: { compilationMode: "infer", target: "19" },
  });
  if (result.fatal || !result.code) {
    throw new Error(
      `React Compiler failed for ${filename}: ${result.errors.map(({ message }) => message).join("; ")}`
    );
  }

  // A data URL has no directory for resolving the component's imports.
  const source = ts.createSourceFile(
    filename,
    result.code,
    ts.ScriptTarget.Latest
  );
  let code = result.code;
  for (const statement of [...source.statements].reverse()) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    const resolved = Bun.resolveSync(specifier.text, dirname(filename));
    code =
      code.slice(0, specifier.getStart(source)) +
      JSON.stringify(resolved) +
      code.slice(specifier.end);
  }

  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
}
