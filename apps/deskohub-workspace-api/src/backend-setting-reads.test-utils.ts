import { relative, resolve } from "node:path";
import { previewRuntimeVariables } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  previewCacheInvalidationQueue,
  previewTopicQueues,
} from "@deskohub/workspace-cloud-run/preview-generation";
import ts from "typescript";

const repository = resolve(import.meta.dir, "../../..");

interface SourceFile {
  /** The path from the repository root. */
  readonly path: string;
  readonly text: string;
}

/**
 * Our own source files whose code the production entrypoint's bundle keeps.
 * Installed packages stay outside: the settings they read are theirs, not
 * the backend's.
 */
export const productionSourceFiles = async (): Promise<
  ReadonlyArray<SourceFile>
> => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "main.ts")],
    root: repository,
    target: "node",
    format: "esm",
    metafile: true,
    plugins: [
      {
        name: "own-source-only",
        setup({ onResolve }) {
          onResolve({ filter: /\.html$/ }, ({ path }) => ({
            path,
            external: true,
          }));
          onResolve({ filter: /^[^./]/ }, ({ path, importer }) =>
            path.startsWith("@deskohub/") || importer === ""
              ? undefined
              : { path, external: true }
          );
        },
      },
    ],
  });
  const paths = Object.values(build.metafile?.outputs ?? {}).flatMap(
    ({ inputs }) =>
      Object.entries(inputs)
        .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
        .map(([path]) => relative(repository, resolve(path)))
  );
  return Promise.all(
    paths.map(async (path) => ({
      path,
      text: await Bun.file(resolve(repository, path)).text(),
    }))
  );
};

/** Config members that combine configs rather than read a setting. */
const configCombinators = new Set([
  "ConfigError",
  "all",
  "fail",
  "flatMap",
  "isConfig",
  "map",
  "mapEffect",
  "option",
  "orElse",
  "succeed",
  "unwrap",
  "withDefault",
]);

/** Config readers whose setting name follows another argument. */
const namedSecond = new Set(["Literal", "Literals", "schema"]);

/**
 * Reads whose name comes from a list instead of the call, by file and
 * expression. The names come from the list the code itself loops over.
 */
const listedReads: Readonly<Record<string, ReadonlyArray<string>>> = {
  "packages/workspace-backend/src/shared/backend/queue/preview-task-publication.ts:name":
    previewRuntimeVariables,
  "packages/workspace-backend/src/shared/backend/queue/configured-cloud-tasks-publisher.ts:variable":
    [previewCacheInvalidationQueue, ...Object.values(previewTopicQueues)].map(
      ({ variable }) => variable
    ),
};

/** `readEnvSchema` itself reads by parameter; its callers name the schema. */
const schemaReader = {
  name: "readEnvSchema",
  file: "packages/workspace-backend/src/shared/env/env-schema-config.ts",
};

interface SettingReads {
  /** Each setting name with the places that read it. */
  readonly names: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Reads whose setting name the scan cannot tell. */
  readonly unresolved: ReadonlyArray<string>;
}

const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

const isProcessEnvironment = (node: ts.Node) =>
  ts.isPropertyAccessExpression(node) &&
  node.name.text === "env" &&
  /^(?:(?:globalThis\.)?(?:process|Bun)|import\.meta)$/.test(
    node.expression.getText()
  );

/** An import that lets code read settings under a name the scan ignores. */
const isRenamedReader = (node: ts.Node) => {
  if (!ts.isImportSpecifier(node)) return false;
  const { moduleSpecifier } = node.parent.parent.parent;
  const module = ts.isStringLiteral(moduleSpecifier)
    ? moduleSpecifier.text
    : "";
  const imported = (node.propertyName ?? node.name).text;
  return (
    module === "effect/Config" ||
    (module === "effect" &&
      imported === "Config" &&
      node.name.text !== "Config") ||
    (/^(?:node:)?process$/.test(module) && imported === "env")
  );
};

/** The function whose parameter `name` is in scope at `node`, if any. */
const parameterOf = (node: ts.Node, name: string) => {
  for (let at = node.parent; at; at = at.parent) {
    if (!ts.isFunctionLike(at)) continue;
    const index = at.parameters.findIndex(
      (parameter) => parameter.name.getText() === name
    );
    if (index < 0) continue;
    const owner = ts.isVariableDeclaration(at.parent) ? at.parent : at;
    return {
      index,
      functionName:
        owner.name && ts.isIdentifier(owner.name) ? owner.name.text : undefined,
    };
  }
  return undefined;
};

/**
 * Every setting the given files read: `Config` reads, `process.env` reads
 * and `readEnvSchema` schemas. A name passed through a helper's parameter is
 * followed to that helper's callers in the same file. Anything else is
 * reported as unresolved, so an unfamiliar way to read a setting fails the
 * caller instead of going unseen.
 */
export const readSettings = (
  sources: ReadonlyArray<SourceFile>
): SettingReads => {
  const names = new Map<string, string[]>();
  const unresolved: string[] = [];
  const files = sources
    .filter(
      ({ path, text }) =>
        /\.[cm]?[jt]sx?$/.test(path) &&
        // Every form below spells one of these; parsing the rest is slow.
        /\bConfig\b|\benv\b|EnvSchema\b/.test(text)
    )
    .map(({ path, text }) =>
      ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    );
  const place = (node: ts.Node) => {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    return `${file.fileName}:${line + 1}`;
  };
  const read = (name: string, node: ts.Node) => {
    names.set(name, [...(names.get(name) ?? []), place(node)]);
  };
  const giveUp = (node: ts.Node) => {
    unresolved.push(
      `${place(node)} ${node.getText().replaceAll(/\s+/g, " ").slice(0, 120)}`
    );
  };

  /** Reads the setting `argument` names, following helper parameters. */
  const readName = (
    argument: ts.Node | undefined,
    call: ts.Node,
    followed: ReadonlySet<string> = new Set()
  ): void => {
    if (argument === undefined) {
      giveUp(call);
      return;
    }
    if (ts.isStringLiteralLike(argument)) {
      read(argument.text, argument);
      return;
    }
    if (ts.isTemplateExpression(argument) && argument.head.text !== "") {
      read(`${argument.head.text}*`, argument);
      return;
    }
    const file = argument.getSourceFile();
    const listed = listedReads[`${file.fileName}:${argument.getText()}`];
    if (listed) {
      for (const name of listed) read(name, argument);
      return;
    }
    const parameter = ts.isIdentifier(argument)
      ? parameterOf(argument, argument.text)
      : undefined;
    const helper = parameter?.functionName;
    if (!parameter || !helper || followed.has(helper)) {
      giveUp(call);
      return;
    }
    walk(file, (node) => {
      if (!ts.isIdentifier(node) || node.text !== helper) return;
      const { parent } = node;
      if (ts.isCallExpression(parent) && parent.expression === node) {
        readName(
          parent.arguments[parameter.index],
          parent,
          new Set([...followed, helper])
        );
      } else if (
        // An alias or an exported helper has callers this does not show.
        !ts.isVariableDeclaration(parent) ||
        parent.name !== node ||
        ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export
      ) {
        giveUp(node);
      }
    });
  };

  /** Reads every field of the `Schema.Struct` constant `argument` names. */
  const readSchema = (argument: ts.Node | undefined, call: ts.Node) => {
    let resolved = false;
    for (const file of files) {
      walk(file, (node) => {
        if (
          !ts.isVariableDeclaration(node) ||
          node.name.getText() !== argument?.getText() ||
          !node.initializer ||
          !ts.isCallExpression(node.initializer) ||
          node.initializer.expression.getText() !== "Schema.Struct"
        ) {
          return;
        }
        const [fields] = node.initializer.arguments;
        if (!fields || !ts.isObjectLiteralExpression(fields)) return;
        resolved = true;
        for (const field of fields.properties) {
          if (ts.isPropertyAssignment(field) && ts.isIdentifier(field.name)) {
            read(field.name.text, field);
          } else {
            giveUp(field);
          }
        }
      });
    }
    if (!resolved) giveUp(call);
  };

  /** Reads the members a `process.env` alias is asked for in its file. */
  const readAlias = (alias: string, file: ts.SourceFile) =>
    walk(file, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === alias
      ) {
        read(node.name.text, node);
      }
    });

  const readEnvironment = (node: ts.Node) => {
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent)) {
      read(parent.name.text, parent);
    } else if (ts.isElementAccessExpression(parent)) {
      readName(parent.argumentExpression, parent);
    } else if (
      ts.isVariableDeclaration(parent) &&
      ts.isIdentifier(parent.name)
    ) {
      readAlias(parent.name.text, node.getSourceFile());
    } else {
      giveUp(parent);
    }
  };

  for (const file of files) {
    walk(file, (node) => {
      if (isProcessEnvironment(node)) return readEnvironment(node);
      if (isRenamedReader(node)) return giveUp(node);
      if (
        !ts.isPropertyAccessExpression(node) ||
        node.expression.getText() !== "Config"
      ) {
        if (
          ts.isCallExpression(node) &&
          node.expression.getText() === schemaReader.name
        ) {
          readSchema(node.arguments[0], node);
        }
        return;
      }
      if (configCombinators.has(node.name.text)) return;
      const { parent } = node;
      if (!ts.isCallExpression(parent) || parent.expression !== node) {
        return giveUp(node);
      }
      if (
        file.fileName === schemaReader.file &&
        parent.arguments[0]?.getText() === "name"
      ) {
        return;
      }
      readName(
        parent.arguments[namedSecond.has(node.name.text) ? 1 : 0],
        parent
      );
    });
  }
  return { names, unresolved };
};
