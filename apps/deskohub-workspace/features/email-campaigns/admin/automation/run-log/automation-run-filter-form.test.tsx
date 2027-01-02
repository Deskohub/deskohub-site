import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import {
  type WorkspaceActionExecute,
  workspaceActionCallbacks,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

mock.module("@/features/administration/actions", () => ({
  findAdministrationCustomerId: async () => ({}),
}));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);
const { AutomationRunFilterForm } = await import(
  "./automation-run-filter-form"
);

const locale = "en-US";
const phone = "2025550148";

type LookupResult = { readonly customerId: string | undefined };

const filterForm = (appliedCustomerId = "") => (
  <RouteLocaleProvider locale={locale}>
    <AutomationRunFilterForm
      action={administrationHref("/[locale]/admin/orders")}
      appliedCustomerId={appliedCustomerId}
    >
      <select defaultValue="" name="state">
        <option value="">any</option>
        <option value="ended">ended</option>
      </select>
    </AutomationRunFilterForm>
  </RouteLocaleProvider>
);

const renderFilter = (appliedCustomerId?: string) => {
  const execute = mock<WorkspaceActionExecute>();
  let callbacks:
    | ReturnType<typeof workspaceActionCallbacks<LookupResult>>
    | undefined;
  workspaceUseAction.mockImplementation((_action, options) => {
    callbacks = workspaceActionCallbacks(options, execute);
    return { execute, isExecuting: false };
  });
  const view = render(filterForm(appliedCustomerId));
  const form = elementOf(view.container.querySelector("form"), HTMLFormElement);
  /** The address query of each navigation the form starts. */
  const sent: string[] = [];
  form.submit = () => {
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(form)) {
      query.set(name, String(value));
    }
    sent.push(query.toString());
  };
  return {
    execute,
    sent,
    view,
    search: (text: string) => {
      fireEvent.input(
        view.getByLabelText(
          m.emailAutomationRunsFilterCustomer({}, { locale })
        ),
        { target: { value: text } }
      );
      fireEvent.submit(form);
    },
    found: (customerId: string | undefined) =>
      act(() => callbacks?.onSuccess({ data: { customerId } })),
  };
};

describe("AutomationRunFilterForm", () => {
  afterEach(() => cleanup());
  afterAll(async () => {
    workspaceUseAction.mockReset();
    await unregisterWorkspaceComponentTestEnv();
  });

  test("can't be sent before the page is ready", () => {
    workspaceUseAction.mockReturnValue({ execute: mock(), isExecuting: false });
    const page = document.createElement("div");
    page.innerHTML = renderToString(filterForm());

    expect(
      elementOf(page.querySelector('button[type="submit"]'), HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(
      page.querySelector("#automation-run-customer")?.hasAttribute("name")
    ).toBe(false);
  });

  test("a phone number of digits never reaches the address", () => {
    const { execute, found, search, sent, view } = renderFilter();

    search(phone);
    expect(execute).toHaveBeenCalledWith({ customerId: phone });
    expect(sent).toEqual([]);
    found(undefined);

    expect(sent).toEqual([]);
    expect(view.getByRole("alert").textContent).not.toBe("");
  });

  test("a known customer's ID reaches the address with the other choices", () => {
    const { found, search, sent, view } = renderFilter();
    fireEvent.change(view.getByRole("combobox"), {
      target: { value: "ended" },
    });

    search(" 9000000000000001 ");
    found("9000000000000001");

    expect(sent).toEqual(["state=ended&customer=9000000000000001"]);
  });

  test("the applied customer and an empty field need no lookup", () => {
    const { execute, search, sent } = renderFilter("9000000000000001");

    search("9000000000000001");
    search("");

    expect(execute).not.toHaveBeenCalled();
    expect(sent).toEqual([
      "state=&customer=9000000000000001",
      "state=&customer=",
    ]);
  });
});
