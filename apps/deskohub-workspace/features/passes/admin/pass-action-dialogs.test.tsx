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
  offersReassignment: true,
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

test.each([
  ["shortening", m.passActionsValidity],
  ["reassignment", m.passActionsReassign],
] as const)(
  "a saved %s clears the amounts typed in every dialog",
  async (_change, action) => {
    const view = render(dialogs());
    const open = (name: string) =>
      fireEvent.click(view.getByRole("button", { name }));
    const close = () =>
      fireEvent.keyDown(view.getByRole("dialog"), { key: "Escape" });
    const chooseLastDay = (value: string) => {
      const field = view.getByRole("combobox");
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    const refund = () =>
      elementOf(view.getByRole("spinbutton"), HTMLInputElement);

    open(m.passActionsCancel({}, { locale }));
    fireEvent.change(refund(), { target: { value: "2300" } });
    close();
    open(m.passActionsValidity({}, { locale }));
    chooseLastDay("2026-12-19");
    fireEvent.change(refund(), { target: { value: "100" } });
    close();

    open(action({}, { locale }));
    const form = view.getByRole("dialog").querySelector("form");
    fireEvent.submit(elementOf(form, HTMLFormElement));
    await act(async () =>
      submitted[0]?.onSuccess({
        data: { passId: pass.passId, status: "completed" },
      })
    );
    view.rerender(
      dialogs({ refundLimit: 245_000, cancellationRefund: 185_000 })
    );

    open(m.passActionsCancel({}, { locale }));
    expect(refund().value).toBe("1850");
    close();
    open(m.passActionsValidity({}, { locale }));
    chooseLastDay("2026-12-19");
    // 11 of the pass's 60 days, at CZK 3,000.
    expect(refund().value).toBe("550");
  }
);

test("a pass that can't move to another holder has no reassignment", () => {
  const view = render(dialogs({ offersReassignment: false }));
  expect(
    view.queryAllByRole("button", {
      name: m.passActionsReassign({}, { locale }),
    })
  ).toHaveLength(0);
});
