import { expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";
import { callsNamed, parseTrackedSource } from "@/scripts/shared/source-ast";

const workspaceRoot = join(import.meta.dir, "../../..");
const administrationPath =
  /(^|\/)(admin|admin-cli|administration|administrators)\//;

test("every administration server action runs through the boundary that records changes", () => {
  const actionModules = [
    ...new Glob("{app,features}/**/*.{ts,tsx}").scanSync(workspaceRoot),
  ]
    .filter((path) => administrationPath.test(path) && !path.includes(".test."))
    .map((path) => ({
      path,
      ast: parseTrackedSource(join(workspaceRoot, path)).ast,
    }))
    .filter(({ ast }) =>
      ast.body.some(
        (statement) =>
          statement.type === "ExpressionStatement" &&
          statement.directive === "use server"
      )
    );

  expect(actionModules.length).toBeGreaterThan(0);
  expect(
    actionModules
      .filter(
        ({ ast }) =>
          callsNamed(ast, "defineAdministrationAction").length +
            callsNamed(ast, "campaignOperationAction").length ===
            0 ||
          callsNamed(ast, "defineWorkspaceAction").length > 0 ||
          callsNamed(ast, "defineWorkspaceStateAction").length > 0
      )
      .map(({ path }) => path)
  ).toEqual([]);
});
