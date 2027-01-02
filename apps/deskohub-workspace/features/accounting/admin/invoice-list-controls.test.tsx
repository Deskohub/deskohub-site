import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
mock.module("@/features/administration/actions", () => ({
  searchAdministrationCustomers: mock(),
}));
const { act, cleanup, render } = await import("@testing-library/react");
const { renderToString } = await import("react-dom/server");
const { InvoiceFilterForm } = await import("./invoice-list-controls");
const { invoiceListQuery } = await import("./invoice-list-query");

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const filters = (params: Parameters<typeof invoiceListQuery.parse>[0]) => (
  <RouteLocaleProvider locale="en-US">
    <InvoiceFilterForm query={invoiceListQuery.parse(params)} />
  </RouteLocaleProvider>
);

/** What the browser puts in the address when it submits the form. */
const submitted = (container: HTMLElement) => {
  const form = container.querySelector("form");
  if (!form) throw new Error("Expected the filter form");
  return Object.fromEntries(new FormData(form));
};

test("keeps the filters chosen before the page runs, and the search beside them", async () => {
  const page = filters({ customerId: "customer-7" });
  const container = document.body.appendChild(document.createElement("div"));
  container.innerHTML = renderToString(page);
  const early = { payment: "due", delivery: "sent" };
  for (const [name, value] of Object.entries(early)) {
    const select = container.querySelector<HTMLSelectElement>(
      `select[name=${name}]`
    );
    if (!select) throw new Error(`Expected the ${name} filter`);
    select.value = value;
  }

  await act(async () => {
    render(page, { container, hydrate: true });
  });

  expect(submitted(container)).toEqual({ customerId: "customer-7", ...early });
});

test("follows Apply, Back, Clear and Back again", () => {
  const none = { payment: "", delivery: "" };
  const applied = { payment: "due", delivery: "sent" };
  const { container, rerender } = render(filters({}));
  for (const [name, value] of Object.entries(applied)) {
    const select = container.querySelector<HTMLSelectElement>(
      `select[name=${name}]`
    );
    if (!select) throw new Error(`Expected the ${name} filter`);
    select.value = value;
  }
  expect(submitted(container)).toEqual(applied);

  // Each step renders the filters of the address it leads to.
  for (const address of [applied, none, applied, none, applied]) {
    rerender(
      filters(address === applied ? { payment: "due", delivery: "sent" } : {})
    );
    expect(submitted(container)).toEqual(address);
  }
});
