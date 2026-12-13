import { expect, mock, test } from "bun:test";
import { AppLocaleProvider } from "../i18n/locale-context";
import { ListRow } from "../ui/list";
import { elementTree, findAll } from "../ui/testing/element-tree";

const open = mock(async (_path: string, _locale: string) => ({
  type: "opened",
}));
mock.module("../routing/open-workspace-page", () => ({
  openWorkspacePage: open,
}));
const { WorkspaceResources } = await import("./workspace-resources");

test("choosing the gallery before sign-in opens the preview's localized gallery without user data", async () => {
  const tree = elementTree(WorkspaceResources, {}, (children) => (
    <AppLocaleProvider locale="cs-CZ">{children}</AppLocaleProvider>
  ));
  const gallery = findAll(tree, ListRow).find(
    (row) => row.props.label === "Fotogalerie"
  );
  expect(open).not.toHaveBeenCalled();
  await gallery?.props.onPress?.();
  expect(open).toHaveBeenCalledWith("/gallery", "cs-CZ");
});

test("the public FAQ is available from the resource links", async () => {
  const tree = elementTree(WorkspaceResources, {}, (children) => (
    <AppLocaleProvider locale="cs-CZ">{children}</AppLocaleProvider>
  ));
  const faq = findAll(tree, ListRow).find(
    (row) => row.props.label === "Časté dotazy a obsazenost"
  );
  await faq?.props.onPress?.();
  expect(open).toHaveBeenCalledWith("/faq", "cs-CZ");
});
