import { describe, expect, test } from "bun:test";
import { brandThemeVariables } from "@deskohub/brand-tokens";
import postcss, { type Root } from "postcss";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

const normalize = (value: string) => value.replace(/\s+/g, " ").trim();

const declarationsIn = (
  root: Root,
  isTarget: (node: postcss.Container) => boolean
) => {
  const declarations: Record<string, string> = {};
  root.walkDecls((declaration) => {
    if (declaration.parent && isTarget(declaration.parent)) {
      declarations[declaration.prop] = normalize(declaration.value);
    }
  });
  return declarations;
};

describe("brand theme", () => {
  test("the compiled site stylesheet declares the brand tokens", async () => {
    const compiled = postcss.parse(await compileWorkspaceAppStyles());
    const rootVariables = declarationsIn(
      compiled,
      (node) =>
        node.type === "rule" &&
        "selector" in node &&
        node.selector === ":root" &&
        node.parent?.type === "root"
    );

    for (const [name, value] of Object.entries(brandThemeVariables)) {
      expect(rootVariables[name]).toBe(normalize(value ?? ""));
    }
  });
});

describe("theme files", () => {
  test("each theme token is declared in one theme file", async () => {
    const themeDirectory = new URL(".", import.meta.url);
    const glob = new Bun.Glob("*.css");
    const owners = new Map<string, string[]>();
    for await (const file of glob.scan({ cwd: themeDirectory.pathname })) {
      const root = postcss.parse(
        await Bun.file(new URL(file, themeDirectory)).text()
      );
      const declared = new Set<string>();
      root.walkAtRules("theme", (rule) => {
        rule.walkDecls(/^--/, (declaration) => {
          declared.add(declaration.prop);
        });
      });
      for (const token of declared) {
        owners.set(token, [...(owners.get(token) ?? []), file]);
      }
    }

    const redeclared = [...owners].filter(([, files]) => files.length > 1);

    expect(redeclared).toEqual([]);
  });
});
