import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { AdministrationCampaignId } from "@deskohub/workspace-admin-api";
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

mock.module("../../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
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

const campaignId = AdministrationCampaignId.make(
  "01990000-0000-7000-8000-000000000001"
);

type LookupResult =
  | {
      readonly _tag: "Success";
      readonly output: { readonly runs: readonly { customerId: string }[] };
    }
  | {
      readonly _tag: "Failure";
      readonly category: string;
      readonly code: string;
      readonly message: string;
    };
const runsOf = (...customerIds: string[]): LookupResult => ({
  _tag: "Success",
  output: { runs: customerIds.map((customerId) => ({ customerId })) },
});

const filterForm = (appliedCustomerId = "") => (
  <RouteLocaleProvider locale={locale}>
    <AutomationRunFilterForm
      action={administrationHref("/[locale]/admin/orders")}
      appliedCustomerId={appliedCustomerId}
      campaignId={campaignId}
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
    answer: (data: LookupResult) => act(() => callbacks?.onSuccess({ data })),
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
    const { answer, execute, search, sent, view } = renderFilter();

    search(phone);
    expect(execute).toHaveBeenCalledWith({
      operation: "listAutomationRuns",
      input: { campaignId, customerId: phone, limit: 1 },
    });
    expect(sent).toEqual([]);
    answer(runsOf());

    expect(sent).toEqual([]);
    expect(view.getByRole("alert").textContent).not.toBe("");
  });

  test("a failed lookup leaves the address alone and says so", () => {
    const { answer, search, sent, view } = renderFilter();

    search(phone);
    answer({
      _tag: "Failure",
      category: "OperationUnavailable",
      code: "backend-unavailable",
      message: "Unavailable",
    });

    expect(sent).toEqual([]);
    expect(view.getByRole("alert").textContent).not.toBe("");
  });

  test("a known customer's ID reaches the address with the other choices", () => {
    const { answer, search, sent, view } = renderFilter();
    fireEvent.change(view.getByRole("combobox"), {
      target: { value: "ended" },
    });

    search(" 9000000000000001 ");
    answer(runsOf("9000000000000001"));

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
