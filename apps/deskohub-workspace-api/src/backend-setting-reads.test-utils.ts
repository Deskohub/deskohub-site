import { relative, resolve } from "node:path";
import { previewRuntimeVariables } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  previewCacheInvalidationQueue,
  previewTopicQueues,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { accountingSnapshotKeySetting } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import ts from "typescript";

const repository = resolve(import.meta.dir, "../../..");

interface SourceFile {
  /** The path from the repository root. */
  readonly path: string;
  readonly text: string;
}

/** Whether an import names our own source, the only code the scan covers. */
const isOwnModule = (specifier: string) =>
  /^(?:[./]|@deskohub\/)/.test(specifier);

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
            isOwnModule(path) || importer === ""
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

/** Config members that read no setting: its error, and those that combine configs. */
const configNonReaders = new Set([
  "ConfigError",
  "all",
  "fail",
  "flatMap",
  "map",
  "mapEffect",
  "option",
  "orElse",
  "succeed",
  "unwrap",
  "withDefault",
]);

/** Config members that read a setting, with the argument that names it. */
const configReaders: ReadonlyMap<string, number> = new Map([
  ["Boolean", 0],
  ["Date", 0],
  ["Duration", 0],
  ["Finite", 0],
  ["Int", 0],
  ["Literal", 1],
  ["Literals", 1],
  ["LogLevel", 0],
  ["NonEmptyString", 0],
  ["Number", 0],
  ["Port", 0],
  ["Redacted", 0],
  ["String", 0],
  ["URL", 0],
  ["schema", 1],
]);

/**
 * The reads whose name comes from a list instead of the call, by file and
 * argument. The names come from the list the code itself loops over. Each
 * entry covers one read; a second read of the same spelling is reported.
 */
const listedReads: Readonly<Record<string, ReadonlyArray<string>>> = {
  "packages/workspace-backend/src/shared/preview-application-runtime.ts:name":
    previewRuntimeVariables,
  "packages/workspace-backend/src/shared/backend/queue/configured-cloud-tasks-publisher.ts:variable":
    [previewCacheInvalidationQueue, ...Object.values(previewTopicQueues)].map(
      ({ variable }) => variable
    ),
  // One key for each id, by the rule the service itself uses.
  "packages/workspace-backend/src/features/accounting/accounting-snapshot-key.service.ts:accountingSnapshotKeySetting(id)":
    [accountingSnapshotKeySetting("*")],
  // `readEnvSchema` itself: its callers name the schema.
  "packages/workspace-backend/src/shared/env/env-schema-config.ts:name": [],
};

/** Passes the configuration on without reading it; nothing else may. */
const configurationModule =
  "packages/workspace-backend/src/shared/env/inherited-configuration.ts";

/** The names that lead to a setting. The scan accounts for every mention. */
const readers = new Set([
  "Bun",
  "Config",
  "ConfigProvider",
  "process",
  "readEnvSchema",
]);

/**
 * The readers a computed member can reach, through `globalThis` or a
 * namespace. `effect` never comes as a namespace, so `Config` is not one.
 */
const computedReaders = new Set(["Bun", "process", "readEnvSchema"]);

/** Modules that hand out a reader under a name the scan would not know. */
const readerModule =
  /^(?:(?:node:)?process|bun|effect(?:\/(?:index|Config|ConfigProvider)(?:\.\w+)?)?)$/;

/** Of those, the names that are never ordinary words. */
const unmistakableModule = /^(?:node:|effect\/)/;

/** The forms the scan can name a setting in, for a failing test to show. */
export const acceptedReads = [
  "process.env.NAME",
  'process.env["NAME"]',
  'Config.String("NAME") and its siblings, such as Config.Redacted',
  "readEnvSchema(schema) with a Schema.Struct constant",
] as const;

interface SettingReads {
  /** Each setting name with the places that read it. */
  readonly names: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Mentions of a reader that are not a plain read of a named setting. */
  readonly unresolved: ReadonlyArray<string>;
}

const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

/** Binds the files so names resolve to their declarations, without types. */
const parse = (sources: ReadonlyArray<SourceFile>) => {
  const files = new Map(
    sources
      .filter(({ path }) => /\.[cm]?[jt]sx?$/.test(path))
      .map(({ path, text }) => [
        path,
        ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
      ])
  );
  const program = ts.createProgram({
    rootNames: [...files.keys()],
    options: { allowJs: true, noLib: true, noResolve: true },
    host: {
      fileExists: (path) => files.has(path),
      getCanonicalFileName: (path) => path,
      getCurrentDirectory: () => "",
      getDefaultLibFileName: () => "",
      getNewLine: () => "\n",
      getSourceFile: (path) => files.get(path),
      readFile: () => undefined,
      useCaseSensitiveFileNames: () => true,
      writeFile: () => undefined,
    },
  });
  return { files: [...files.values()], checker: program.getTypeChecker() };
};

const isTypeOnly = (node: ts.Node) =>
  ts.isTypeParameterDeclaration(node.parent) ||
  ts.findAncestor(
    node,
    (at) => ts.isTypeNode(at) && !ts.isExpressionWithTypeArguments(at)
  ) !== undefined;

/** Whether `node` is in a pattern an assignment takes values apart with. */
const isAssignmentTarget = (node: ts.Node) =>
  ts.findAncestor(
    node,
    (at) =>
      at.parent !== undefined &&
      ts.isBinaryExpression(at.parent) &&
      at.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      at.parent.left === at
  ) !== undefined;

/** Whether `node` only names a member, as `process` in `{ process: run }`. */
const isMemberName = (node: ts.Identifier | ts.StringLiteralLike) =>
  (ts.isPropertyAssignment(node.parent) ||
    ts.isPropertySignature(node.parent) ||
    ts.isPropertyDeclaration(node.parent) ||
    ts.isMethodDeclaration(node.parent) ||
    ts.isMethodSignature(node.parent)) &&
  node.parent.name === node &&
  !isAssignmentTarget(node);

const isCallee = (node: ts.Node): node is ts.Expression =>
  ts.isCallExpression(node.parent) && node.parent.expression === node;

/** Whether `node` is a computed member's name or a key a pattern takes. */
const isKey = (node: ts.StringLiteralLike) => {
  const { parent } = node;
  return (
    (ts.isElementAccessExpression(parent) &&
      parent.argumentExpression === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    (ts.isPropertyAssignment(parent) &&
      parent.name === node &&
      isAssignmentTarget(node)) ||
    (ts.isCallExpression(parent) &&
      parent.expression.getText().startsWith("Reflect."))
  );
};

/** Whether `node` names a module to import, export from or require. */
const isModuleName = ({ parent }: ts.StringLiteralLike) =>
  ts.isImportDeclaration(parent) ||
  ts.isExportDeclaration(parent) ||
  ts.isExternalModuleReference(parent) ||
  (ts.isCallExpression(parent) &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      /(?:^|\.)(?:require|getBuiltinModule)$/.test(
        parent.expression.getText()
      )));

/** Whether `import ... from "effect"` only takes named members. */
const isNamedImport = ({ parent }: ts.Node) =>
  ts.isImportDeclaration(parent) &&
  !parent.importClause?.name &&
  parent.importClause?.namedBindings !== undefined &&
  ts.isNamedImports(parent.importClause.namedBindings);

/**
 * Every setting the given files read. Only these forms are known:
 *
 * - `process.env.NAME` and `process.env["NAME"]`
 * - `Config.String("NAME")` and the other `configReaders`. The name may be a
 *   template that ends in one value, or a parameter of a helper in the same
 *   file, whose callers are then followed.
 * - `readEnvSchema(schema)`, for a `Schema.Struct` constant
 *
 * Any other mention of a reader is reported as unresolved: another name for
 * it, a destructured or computed member, or passing it on. A new way to read
 * a setting therefore fails the caller. Write the code in a form above
 * rather than add one.
 */
export const readSettings = (
  sources: ReadonlyArray<SourceFile>
): SettingReads => {
  const names = new Map<string, string[]>();
  const unresolved: string[] = [];
  const usedLists = new Set<string>();
  const { files, checker } = parse(sources);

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

  /** Whether `name` is this file's own variable, parameter or function. */
  const isLocal = (name: ts.Identifier) => {
    const declaration = checker.getSymbolAtLocation(name)?.valueDeclaration;
    return (
      declaration !== undefined &&
      (ts.isParameter(declaration) ||
        ts.isVariableDeclaration(declaration) ||
        ts.isFunctionDeclaration(declaration)) &&
      !(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Ambient)
    );
  };

  /**
   * Whether an import from our own source is what `name` means. The module
   * that exports a real reader is reported itself. An installed package is
   * not scanned, so what it exports under a reader's name may be the reader.
   */
  const isImportedFromOwnSource = (name: ts.Identifier) =>
    checker.getSymbolAtLocation(name)?.declarations?.some((declaration) => {
      if (!ts.isImportSpecifier(declaration)) return false;
      const { moduleSpecifier } = declaration.parent.parent.parent;
      return (
        ts.isStringLiteral(moduleSpecifier) && isOwnModule(moduleSpecifier.text)
      );
    }) === true;

  /** The constant arrow function `name` is an unchanged parameter of. */
  const helperOf = (name: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(name);
    const parameter = symbol?.valueDeclaration;
    if (!parameter || !ts.isParameter(parameter)) return undefined;
    const { parent: helper } = parameter;
    if (
      !ts.isArrowFunction(helper) ||
      !ts.isVariableDeclaration(helper.parent) ||
      !ts.isIdentifier(helper.parent.name) ||
      !(ts.getCombinedNodeFlags(helper.parent) & ts.NodeFlags.Const)
    ) {
      return undefined;
    }
    let reassigned = false;
    walk(helper.body, (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        checker.getSymbolAtLocation(node.left) === symbol
      ) {
        reassigned = true;
      }
    });
    return reassigned
      ? undefined
      : {
          declaration: helper.parent,
          name: helper.parent.name.text,
          index: helper.parameters.indexOf(parameter),
        };
  };

  /** Reads the setting an argument of `call` names. */
  const readName = (
    call: ts.CallExpression,
    index: number,
    followed: ReadonlySet<string> = new Set()
  ): void => {
    const argument = call.arguments[index];
    if (
      !argument ||
      call.arguments.slice(0, index).some((other) => ts.isSpreadElement(other))
    ) {
      giveUp(call);
      return;
    }
    if (ts.isStringLiteralLike(argument)) {
      read(argument.text, argument);
      return;
    }
    if (ts.isTemplateExpression(argument)) {
      const [span, ...others] = argument.templateSpans;
      if (argument.head.text && !span?.literal.text && others.length === 0) {
        read(`${argument.head.text}*`, argument);
      } else {
        giveUp(call);
      }
      return;
    }
    const file = argument.getSourceFile();
    const list = `${file.fileName}:${argument.getText()}`;
    const listed = listedReads[list];
    if (listed && !usedLists.has(list)) {
      usedLists.add(list);
      for (const name of listed) read(name, argument);
      return;
    }
    if (!ts.isIdentifier(argument)) {
      giveUp(call);
      return;
    }
    const helper = helperOf(argument);
    if (!helper || followed.has(helper.name)) {
      giveUp(call);
      return;
    }
    walk(file, (node) => {
      if (!ts.isIdentifier(node) || node.text !== helper.name) return;
      if (isCallee(node) && ts.isCallExpression(node.parent)) {
        readName(
          node.parent,
          helper.index,
          new Set([...followed, helper.name])
        );
      } else if (
        // An alias or an exported helper has callers this does not show.
        node.parent !== helper.declaration ||
        ts.getCombinedModifierFlags(helper.declaration) &
          ts.ModifierFlags.Export
      ) {
        giveUp(node);
      }
    });
  };

  /** Reads every field of the one `Schema.Struct` constant `call` is given. */
  const readSchema = (call: ts.CallExpression) => {
    const [argument] = call.arguments;
    if (!argument || !ts.isIdentifier(argument)) {
      giveUp(call);
      return;
    }
    const declarations: ts.VariableDeclaration[] = [];
    for (const file of files) {
      if (!file.text.includes(argument.text)) continue;
      walk(file, (node) => {
        if (
          ts.isVariableDeclaration(node) &&
          node.name.getText() === argument.text
        ) {
          declarations.push(node);
        }
      });
    }
    const [schema, ...others] = declarations;
    const struct = schema?.initializer;
    if (
      !schema ||
      others.length > 0 ||
      !(ts.getCombinedNodeFlags(schema) & ts.NodeFlags.Const) ||
      !struct ||
      !ts.isCallExpression(struct) ||
      struct.expression.getText() !== "Schema.Struct"
    ) {
      giveUp(call);
      return;
    }
    const [fields] = struct.arguments;
    if (!fields || !ts.isObjectLiteralExpression(fields)) {
      giveUp(call);
      return;
    }
    for (const field of fields.properties) {
      if (ts.isPropertyAssignment(field) && ts.isIdentifier(field.name)) {
        read(field.name.text, field);
      } else {
        giveUp(field);
      }
    }
  };

  /** Reads `process.env.NAME`; other members of `process` hold no setting. */
  const readProcess = (name: ts.Identifier) => {
    const member = name.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== name) {
      giveUp(name);
      return;
    }
    if (member.name.text !== "env") return;
    const setting = member.parent;
    if (ts.isPropertyAccessExpression(setting)) {
      read(setting.name.text, setting);
    } else if (
      ts.isElementAccessExpression(setting) &&
      setting.expression === member &&
      ts.isStringLiteralLike(setting.argumentExpression)
    ) {
      read(setting.argumentExpression.text, setting);
    } else {
      giveUp(member);
    }
  };

  const readConfig = (name: ts.Identifier) => {
    const member = name.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== name) {
      giveUp(member);
      return;
    }
    if (configNonReaders.has(member.name.text)) return;
    if (!ts.isCallExpression(member.parent) || !isCallee(member)) {
      giveUp(member);
      return;
    }
    const index = configReaders.get(member.name.text);
    if (index === undefined) {
      giveUp(member.parent);
      return;
    }
    readName(member.parent, index);
  };

  const readMention = (name: ts.Identifier) => {
    if (isMemberName(name)) return;
    const { parent } = name;
    if (ts.isImportSpecifier(parent) && !parent.propertyName) {
      if (name.text === "ConfigProvider") giveUp(parent);
      return;
    }
    if (name.text === "readEnvSchema") {
      if (isCallee(name) && ts.isCallExpression(parent)) {
        readSchema(parent);
        return;
      }
      if (ts.isVariableDeclaration(parent) && parent.name === name) return;
      giveUp(name);
      return;
    }
    if (isLocal(name) || ts.isTypeOfExpression(parent)) return;
    if (name.text === "process") {
      if (isImportedFromOwnSource(name)) return;
      const isMethodCall =
        ts.isPropertyAccessExpression(parent) &&
        parent.name === name &&
        isCallee(parent);
      if (!isMethodCall) readProcess(name);
      return;
    }
    if (name.text === "Config") {
      readConfig(name);
      return;
    }
    const isBunMember =
      name.text === "Bun" &&
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === name &&
      parent.name.text !== "env";
    if (!isBunMember) giveUp(name);
  };

  for (const file of files) {
    walk(file, (node) => {
      if (ts.isIdentifier(node)) {
        if (
          readers.has(node.text) &&
          // A value of a provider's type can be read, so its type counts.
          (node.text === "ConfigProvider"
            ? file.fileName !== configurationModule
            : !isTypeOnly(node))
        ) {
          readMention(node);
        }
      } else if (ts.isStringLiteralLike(node)) {
        if (
          (unmistakableModule.test(node.text) &&
            readerModule.test(node.text)) ||
          (isModuleName(node) &&
            readerModule.test(node.text) &&
            !(node.text === "effect" && isNamedImport(node))) ||
          (computedReaders.has(node.text) && isKey(node))
        ) {
          giveUp(node.parent);
        }
      } else if (
        // A computed member of `globalThis` may be any reader.
        ts.isElementAccessExpression(node) &&
        node.expression.getText() === "globalThis" &&
        !ts.isStringLiteralLike(node.argumentExpression)
      ) {
        giveUp(node);
      } else if (
        ts.isMetaProperty(node) &&
        node.keywordToken === ts.SyntaxKind.ImportKeyword &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name.text !== "env"
        )
      ) {
        giveUp(node.parent);
      }
    });
  }
  return { names, unresolved };
};
