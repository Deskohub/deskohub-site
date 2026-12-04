import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { memo, type ReactNode } from "react";
import * as components from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { SecretEntry } from "./secrets.server";

type Column = {
  readonly cell: (context: { row: { original: SecretEntry } }) => ReactNode;
};

// React Compiler memoizes the shared table's body rows by row identity, so a
// row's cells render once and keep that output. This stand-in table does the
// same; the actions column still renders on every pass, as it does compiled.
const FrozenCells = memo(
  ({ columns, item }: { columns: readonly Column[]; item: SecretEntry }) =>
    columns.map((column, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: Columns are positional.
      <td key={index}>{column.cell({ row: { original: item } })}</td>
    )),
  (previous, next) => previous.item.name === next.item.name
);

mock.module("@/features/administration/components", () => ({
  ...components,
  AdministrationDataTable: ({
    columns,
    data,
    renderActions,
  }: {
    columns: readonly Column[];
    data: readonly SecretEntry[];
    renderActions: (item: SecretEntry) => ReactNode;
  }) => (
    <table>
      <tbody>
        {data.map((item) => (
          <tr key={item.name}>
            <FrozenCells columns={columns} item={item} />
            <td>{renderActions(item)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

registerWorkspaceComponentTestEnv();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { SecretTable } = await import("./secret-table");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await unregisterWorkspaceComponentTestEnv();
});

test("reveals a value when the table keeps its rendered cells", () => {
  const locale = "en-US";
  const view = render(
    <RouteLocaleProvider locale={locale}>
      <SecretTable
        secrets={[{ name: "CONFIGURED", state: "set", value: "s3cr3t" }]}
      />
    </RouteLocaleProvider>
  );

  fireEvent.click(
    view.getByRole("button", {
      name: m.secretsReveal({ name: "CONFIGURED" }, { locale }),
    })
  );
  expect(view.getByText("s3cr3t")).toBeDefined();

  fireEvent.click(
    view.getByRole("button", {
      name: m.secretsHide({ name: "CONFIGURED" }, { locale }),
    })
  );
  expect(view.queryByText("s3cr3t")).toBeNull();
});
