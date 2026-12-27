import { expect, test } from "bun:test";
import { join, relative } from "node:path";
import ts from "typescript";

// The project can't turn `checkJs` on: the scripts import modules from folders
// that aren't annotated yet, and TypeScript would report those too. Each script
// opts in instead, and one without the comment would pass unchecked.
const optsIn = (source: string) =>
  source.replace(/^#!.*\n/, "").startsWith("// @ts-check\n");

test("every script in the project opts in to type checking", async () => {
  const { config } = ts.readConfigFile(
    join(import.meta.dir, "tsconfig.json"),
    ts.sys.readFile
  );
  const { fileNames } = ts.parseJsonConfigFileContent(
    config,
    ts.sys,
    import.meta.dir
  );
  const scripts = fileNames.filter((fileName) => fileName.endsWith(".mjs"));
  expect(scripts).not.toEqual([]);

  const unchecked: string[] = [];
  for (const script of scripts) {
    if (!optsIn(await Bun.file(script).text())) {
      unchecked.push(relative(import.meta.dir, script));
    }
  }
  expect(unchecked).toEqual([]);
});
