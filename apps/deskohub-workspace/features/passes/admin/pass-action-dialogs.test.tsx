import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ComponentProps } from "react";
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
import { plainDateStringSchema } from "@/shared/utils/temporal";

// react-dom decides how to synthesize change events while it is evaluated, so
// the DOM environment must exist before @testing-library/react loads.
registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);

mock.module("./pass-action", () => ({ submitPassAction: mock() }));
mock.module("@/features/administration/customer-search", () => ({
  CustomerSearch: () => null,
}));
const { PassAdjustmentDialogs } = await import("./pass-action-dialogs");

const locale = "en-US";
const date = plainDateStringSchema.make;
type Pass = ComponentProps<typeof PassAdjustmentDialogs>["pass"];
const pass: Pass = {
  passId: "00000000-0000-4000-8000-000000000002",
  holderAccountId: "synthetic-holder",
  holderVersion: 0,
  product: "entry-pack",
  validFrom: date("2026-11-01"),
  validUntil: date("2026-12-31"),
  validityRange: { earliest: date("2026-11-10"), latest: null },
  today: date("2026-11-10"),
  paidValue: 300_000,
  complimentary: false,
  refundable: true,
  refundLimit: 300_000,
  refundCredits: [],
  unassignedRefund: 0,
  cancellationRefund: 240_000,
  refusals: { validity: null, reassign: null, cancel: null },
};

const execute = mock<WorkspaceActionExecute>();
let submitted: ReturnType<typeof workspaceActionCallbacks>[] = [];

const dialogs = (changes?: Partial<Pass>) => (
  <RouteLocaleProvider locale={locale}>
    <PassAdjustmentDialogs pass={{ ...pass, ...changes }} />
  </RouteLocaleProvider>
);

beforeEach(() => {
  submitted = [];
  execute.mockClear();
  workspaceUseAction.mockImplementation((_action, options) => {
    const callbacks = workspaceActionCallbacks(options, execute);
    return {
      isExecuting: false,
      execute: (input: Parameters<WorkspaceActionExecute>[0]) => {
        execute(input);
        submitted.push(callbacks);
      },
    };
  });
});
afterEach(() => cleanup());
afterAll(async () => {
  workspaceUseAction.mockReset();
  await unregisterWorkspaceComponentTestEnv();
});

test("a saved shortening leaves a fresh suggestion for the next one", async () => {
  const view = render(dialogs());
  const openValidity = () =>
    fireEvent.click(
      view.getByRole("button", { name: m.passActionsValidity({}, { locale }) })
    );
  const chooseLastDay = (value: string) => {
    const field = view.getByRole("combobox");
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  const refund = () =>
    elementOf(view.getByRole("spinbutton"), HTMLInputElement);

  openValidity();
  chooseLastDay("2026-12-19");
  fireEvent.change(refund(), { target: { value: "100" } });
  fireEvent.submit(elementOf(refund().form, HTMLFormElement));
  expect(execute).toHaveBeenCalledTimes(1);
  await act(async () =>
    submitted[0]?.onSuccess({
      data: { passId: pass.passId, status: "completed" },
    })
  );
  view.rerender(
    dialogs({
      validUntil: date("2026-12-20"),
      refundLimit: 290_000,
      refundCredits: [
        {
          from: date("2026-12-20"),
          until: date("2026-12-31"),
          value: 10_000,
        },
      ],
    })
  );

  openValidity();
  chooseLastDay("2026-12-05");
  // 14 of the pass's 49 remaining days, at CZK 3,000.
  expect(refund().value).toBe("857");
});

test("a change the server would refuse shows its reason instead of the form", () => {
  const view = render(
    dialogs({
      refusals: {
        validity: "successor-present",
        reassign: "first-use",
        cancel: "pending-claims",
      },
    })
  );
  for (const [action, reason] of [
    [m.passActionsValidity, m.passActionsSuccessorPresent],
    [m.passActionsReassign, m.passActionsFirstUse],
    [m.passActionsCancel, m.passActionsPendingClaims],
  ] as const) {
    fireEvent.click(view.getByRole("button", { name: action({}, { locale }) }));
    const dialog = view.getByRole("dialog");
    expect(dialog.textContent).toContain(reason({}, { locale }));
    expect(dialog.querySelector("form")).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
  }
});
