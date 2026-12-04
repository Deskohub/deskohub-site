import { dirname } from "node:path";
import { transformAsync } from "@babel/core";
import reactCompiler from "babel-plugin-react-compiler";
import ts from "typescript";

export async function importCompiledComponent<T>(filename: string): Promise<T> {
  const result = await transformAsync(await Bun.file(filename).text(), {
    babelrc: false,
    configFile: false,
    filename,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [reactCompiler],
  });
  if (!result?.code)
    throw new Error(`React Compiler produced no code for ${filename}`);

  const { outputText } = ts.transpileModule(result.code, {
    fileName: filename,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
    },
  });
  // A data URL has no directory for resolving the component's imports.
  const resolved = await transformAsync(outputText, {
    babelrc: false,
    configFile: false,
    plugins: [
      {
        visitor: {
          ImportDeclaration({ node }) {
            node.source.value = Bun.resolveSync(
              node.source.value,
              dirname(filename)
            );
          },
        },
      },
    ],
  });
  if (!resolved?.code)
    throw new Error(`Could not resolve imports for ${filename}`);
  return import(
    `data:text/javascript;base64,${Buffer.from(resolved.code).toString("base64")}`
  );
}
