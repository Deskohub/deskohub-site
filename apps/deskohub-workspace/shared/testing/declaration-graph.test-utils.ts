import { readFile } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import ts from "typescript";

const scriptKinds: Readonly<Record<string, ts.ScriptKind>> = {
  ".ts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
};

/** The compiled translations: thousands of functions that only return text. */
const compiledMessages = "/paraglide/";

/** Statements a module runs when it loads, outside any named declaration. */
const onLoad = "(on load)";
/** Everything a module exports, as `import *` and `import()` take it. */
const everything = "(everything)";
const exported = "export ";

/** One declaration of a module, or one of the module's exports. */
const at = (path: string, name: string) => `${path}#${name}`;

/** All a module exports and does, where a graph starts from it. */
export const wholeModule = (path: string) => at(path, everything);

export const moduleOf = (declaration: string) =>
  declaration.slice(0, declaration.lastIndexOf("#"));

interface Declaration {
  /** What the code names: identifiers, members and whole string literals. */
  readonly names: Set<string>;
  /** The identifiers that may refer to another declaration or an import. */
  readonly references: Set<string>;
  /** Modules loaded with `import()`. */
  readonly loads: Set<string>;
}

interface SourceModule {
  readonly declarations: Map<string, Declaration>;
  /** The same declarations without the code `isSkipped` names. */
  readonly kept: Map<string, Declaration>;
  /** Local name to what it imports. */
  readonly imports: Map<string, string>;
  /** Exported name to a local name, or to what it re-exports. */
  readonly exports: Map<
    string,
    { readonly local: string } | { readonly from: string }
  >;
  /** Modules of `export * from`. */
  readonly reexported: string[];
}

const isMemberName = (node: ts.Identifier) => {
  const { parent } = node;
  return (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent)) &&
    parent.name === node
  );
};

const boundNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isBindingElement(element) ? boundNames(element.name) : []
      );

const isExported = (statement: ts.Statement) =>
  ts.canHaveModifiers(statement) &&
  ts
    .getModifiers(statement)
    ?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) === true;

const isDefault = (statement: ts.Statement) =>
  ts.canHaveModifiers(statement) &&
  ts
    .getModifiers(statement)
    ?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword) === true;

const isTypeOnly = (node: ts.Node) =>
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node));

const importsOnlyTypes = (clause: ts.ImportClause) =>
  clause.isTypeOnly ||
  (!clause.name &&
    clause.namedBindings !== undefined &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.every((element) => element.isTypeOnly));

/**
 * What a source file declares and what each declaration mentions, types left
 * out. `resolveModule` gives the repository path an import loads, or nothing
 * for an installed package.
 */
const readModule = (
  path: string,
  text: string,
  resolveModule: (specifier: string) => string | undefined,
  isSkipped: (node: ts.Node) => boolean
): SourceModule => {
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKinds[extname(path)]
  );
  const module: SourceModule = {
    declarations: new Map(),
    kept: new Map(),
    imports: new Map(),
    exports: new Map(),
    reexported: [],
  };
  const resolved = (specifier: ts.Expression | undefined) =>
    specifier && ts.isStringLiteralLike(specifier)
      ? resolveModule(specifier.text)
      : undefined;

  const declarationIn = (
    declarations: Map<string, Declaration>,
    name: string
  ) => {
    const declaration = declarations.get(name) ?? {
      names: new Set(),
      references: new Set(),
      loads: new Set(),
    };
    declarations.set(name, declaration);
    return declaration;
  };
  const declare = (name: string, declared: ts.Node) => {
    const all = declarationIn(module.declarations, name);
    const kept = declarationIn(module.kept, name);
    const visit = (node: ts.Node, into: readonly Declaration[]): void => {
      if (isTypeOnly(node)) return;
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
        for (const { names, references } of into) {
          names.add(node.text);
          if (ts.isIdentifier(node) && !isMemberName(node)) {
            references.add(node.text);
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        const loaded = resolved(node.arguments[0]);
        if (loaded)
          for (const { loads } of into) loads.add(at(loaded, everything));
      }
      ts.forEachChild(node, (child) =>
        visit(child, into.length > 1 && isSkipped(child) ? [all] : into)
      );
    };
    visit(declared, [all, kept]);
  };

  const readImport = ({
    importClause,
    moduleSpecifier,
  }: ts.ImportDeclaration) => {
    if (importClause && importsOnlyTypes(importClause)) return;
    const from = resolved(moduleSpecifier);
    if (!from) return;
    if (!importClause) {
      // A module imported for what it does when it loads.
      for (const declarations of [module.declarations, module.kept]) {
        declarationIn(declarations, onLoad).loads.add(at(from, onLoad));
      }
      return;
    }
    if (importClause.name) {
      module.imports.set(
        importClause.name.text,
        at(from, `${exported}default`)
      );
    }
    const bindings = importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      module.imports.set(bindings.name.text, at(from, everything));
    } else if (bindings) {
      for (const {
        isTypeOnly: typeOnly,
        name,
        propertyName,
      } of bindings.elements) {
        if (typeOnly) continue;
        module.imports.set(
          name.text,
          at(from, `${exported}${(propertyName ?? name).text}`)
        );
      }
    }
  };

  const readExport = ({
    exportClause,
    isTypeOnly: typeOnly,
    moduleSpecifier,
  }: ts.ExportDeclaration) => {
    if (typeOnly) return;
    const from = resolved(moduleSpecifier);
    if (moduleSpecifier && !from) return;
    if (!exportClause) {
      if (from) module.reexported.push(from);
    } else if (ts.isNamespaceExport(exportClause)) {
      if (from) {
        module.exports.set(exportClause.name.text, {
          from: at(from, everything),
        });
      }
    } else {
      for (const element of exportClause.elements) {
        if (element.isTypeOnly) continue;
        const { text } = element.propertyName ?? element.name;
        module.exports.set(
          element.name.text,
          from ? { from: at(from, `${exported}${text}`) } : { local: text }
        );
      }
    }
  };

  for (const statement of source.statements) {
    if (isTypeOnly(statement)) continue;
    if (ts.isImportDeclaration(statement)) readImport(statement);
    else if (ts.isExportDeclaration(statement)) readExport(statement);
    else if (ts.isExportAssignment(statement)) {
      declare("default", statement.expression);
      module.exports.set("default", { local: "default" });
    } else if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) {
        for (const name of boundNames(variable.name)) {
          declare(name, variable);
          if (isExported(statement)) module.exports.set(name, { local: name });
        }
      }
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      const name = statement.name?.text ?? "default";
      declare(name, statement);
      if (isExported(statement)) {
        module.exports.set(isDefault(statement) ? "default" : name, {
          local: name,
        });
      }
    } else {
      declare(onLoad, statement);
    }
  }

  // What nothing mentions is there for what it does when the module loads.
  const mentioned = new Set([
    ...[...module.declarations.values()].flatMap(({ references }) => [
      ...references,
    ]),
    ...[...module.exports.values()].flatMap((target) =>
      "local" in target ? [target.local] : []
    ),
  ]);
  const unmentioned = [...module.declarations.keys()].filter(
    (name) => name !== onLoad && !mentioned.has(name)
  );
  for (const name of unmentioned) {
    for (const declarations of [module.declarations, module.kept]) {
      declarationIn(declarations, onLoad).references.add(name);
    }
  }
  return module;
};

/** Where one declaration or export of a read module leads. */
const followingIn = (
  path: string,
  name: string,
  module: SourceModule,
  declarations: SourceModule["declarations"]
) => {
  const following = new Set<string>();
  const follow = (local: string) => {
    if (module.declarations.has(local)) following.add(at(path, local));
    const imported = module.imports.get(local);
    if (imported) following.add(imported);
  };
  if (name !== onLoad) following.add(at(path, onLoad));
  if (name === everything) {
    for (const key of module.exports.keys()) {
      following.add(at(path, `${exported}${key}`));
    }
    for (const from of module.reexported) following.add(at(from, everything));
  } else if (name.startsWith(exported)) {
    const target = module.exports.get(name.slice(exported.length));
    if (!target) {
      for (const from of module.reexported) following.add(at(from, name));
    } else if ("from" in target) following.add(target.from);
    else follow(target.local);
  } else {
    const declaration = declarations.get(name);
    for (const reference of declaration?.references ?? []) {
      if (reference !== name) follow(reference);
    }
    for (const loaded of declaration?.loads ?? []) following.add(loaded);
  }
  return [...following];
};

export interface DeclarationGraph {
  /** What each reached declaration leads to. */
  readonly leadsTo: ReadonlyMap<string, readonly string[]>;
  /** What is left of that without the code `isSkipped` names. */
  readonly keptLeadsTo: ReadonlyMap<string, readonly string[]>;
  /** The names each reached declaration mentions. */
  readonly names: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The files a graph reads, so a test can give it its own. */
export interface ModuleSources {
  readonly read: (path: string) => Promise<string>;
  /** The path an import loads, or nothing outside our own source. */
  readonly resolve: (specifier: string, importer: string) => string | undefined;
}

/** The repository's own source, workspace packages included. */
export const repositorySources = (root: string): ModuleSources => ({
  read: (path) => readFile(join(root, path), "utf8"),
  resolve: (specifier, importer) => {
    try {
      const file = Bun.resolveSync(specifier, dirname(join(root, importer)));
      return file.includes("/node_modules/") ||
        file.includes(compiledMessages) ||
        !(extname(file) in scriptKinds)
        ? undefined
        : relative(root, file);
    } catch (error) {
      if (/^[./]/.test(specifier)) throw error;
      return undefined;
    }
  },
});

/**
 * What loading `entries` leads to, one declaration at a time, so a file that
 * takes one helper from a module doesn't count as using everything else in
 * it. A declaration leads to what its code mentions; a class or a layer to
 * everything in its body. Types lead nowhere. `isSkipped` names code to tell
 * apart, such as a branch only one kind of deployment runs.
 */
export const declarationGraph = async (
  entries: readonly string[],
  { read, resolve }: ModuleSources,
  isSkipped: (node: ts.Node) => boolean = () => false
): Promise<DeclarationGraph> => {
  const modules = new Map<string, SourceModule>();
  const leadsTo = new Map<string, readonly string[]>();
  const keptLeadsTo = new Map<string, readonly string[]>();
  const names = new Map<string, ReadonlySet<string>>();
  const reached = new Set(entries.map(wholeModule));

  for (const declaration of reached) {
    const path = moduleOf(declaration);
    const name = declaration.slice(path.length + 1);
    const module =
      modules.get(path) ??
      readModule(
        path,
        await read(path),
        (specifier) => resolve(specifier, path),
        isSkipped
      );
    modules.set(path, module);
    const following = followingIn(path, name, module, module.declarations);
    leadsTo.set(declaration, following);
    keptLeadsTo.set(declaration, followingIn(path, name, module, module.kept));
    names.set(declaration, module.declarations.get(name)?.names ?? new Set());
    for (const next of following) reached.add(next);
  }
  return { keptLeadsTo, leadsTo, names };
};
