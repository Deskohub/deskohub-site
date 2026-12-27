import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  type WorkspaceActionExecute,
  workspaceActionCallbacks,
  workspaceRouterRefresh,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { m } from "./i18n";
import type {
  ReservationRestorationAction,
  ReservationRestorationResult,
} from "./reservation-restoration";

const execute = mock<WorkspaceActionExecute>();
const restoreReservation: ReservationRestorationAction = mock();
const reservationId = "01980000-0000-7000-8000-00000000abcd";

let action:
  | ReturnType<
      typeof workspaceActionCallbacks<ReservationRestorationResult | undefined>
    >
  | undefined;

const labels = {
  send: m.administrationReservationRestorationOwedEmailSend,
  decline: m.administrationReservationRestorationOwedEmailDecline,
  issue: m.administrationReservationRestorationOwedInvoiceIssue,
};

const renderOwed = async (
  owed: { readonly email: boolean; readonly invoice: boolean } | null
) => {
  const { OwedRestoration } = await import("./owed-restoration");
  const element = (current: typeof owed) => (
    <RouteLocaleProvider locale="en-US">
      <OwedRestoration
        owed={current}
        reservationId={reservationId}
        restoreReservation={restoreReservation}
      />
    </RouteLocaleProvider>
  );
  const view = render(element(owed));
  const button = (label: keyof typeof labels) =>
    view.queryByRole("button", {
      name: labels[label]({}, { locale: "en-US" }),
    });
  return {
    offered: () =>
      (["send", "decline", "issue"] as const).filter(
        (label) => button(label) !== null
      ),
    press: (label: keyof typeof labels) => {
      const found = button(label);
      if (!found) throw new Error(`No ${label} button.`);
      fireEvent.click(found);
    },
    /** The page reloaded with what is owed now. */
    reload: (current: typeof owed) => view.rerender(element(current)),
    notices: () =>
      Array.from(view.getByRole("status").children).map(
        (notice) => notice.textContent
      ),
  };
};

const base = {
  outcome: "already_confirmed",
  email: "not_requested",
  access: "not_needed",
  invoice: null,
} satisfies ReservationRestorationResult;

describe("OwedRestoration", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });
  beforeEach(() => {
    execute.mockClear();
    workspaceRouterRefresh.mockClear();
    workspaceUseAction.mockReset();
    workspaceUseAction.mockImplementation((_action, options) => {
      action = workspaceActionCallbacks(options, execute);
      return { execute, isExecuting: false, result: {} };
    });
  });
  afterEach(() => {
    cleanup();
  });
  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await unregisterWorkspaceComponentTestEnv();
  });

  test("offers what settles each owed item, and nothing when none is owed", async () => {
    const offered = async (owed: Parameters<typeof renderOwed>[0]) => {
      const view = await renderOwed(owed);
      const buttons = view.offered();
      cleanup();
      return buttons;
    };

    expect(await offered(null)).toEqual([]);
    expect(await offered({ email: true, invoice: false })).toEqual([
      "send",
      "decline",
    ]);
    expect(await offered({ email: true, invoice: true })).toEqual([
      "send",
      "decline",
    ]);
    expect(await offered({ email: false, invoice: true })).toEqual(["issue"]);
  });

  test.each([
    ["send", { email: true, invoice: false }, { sendRestorationEmail: true }],
    [
      "decline",
      { email: true, invoice: false },
      { declineOwedRestorationEmail: true, sendRestorationEmail: false },
    ],
    ["issue", { email: false, invoice: true }, { sendRestorationEmail: false }],
  ] as const)(
    "%s asks the restore for exactly that",
    async (label, owed, choice) => {
      const view = await renderOwed(owed);

      view.press(label);

      expect(execute.mock.calls).toEqual([
        [{ reservationId, acknowledgeRefundedPayment: false, ...choice }],
      ]);
    }
  );

  test("keeps the outcome on the page once nothing is owed", async () => {
    const view = await renderOwed({ email: true, invoice: false });
    view.press("send");
    await act(async () =>
      action?.onSuccess({ data: { ...base, email: "sent" } })
    );

    expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
    view.reload(null);

    expect(view.offered()).toEqual([]);
    expect(view.notices()).toHaveLength(1);
  });

  test("tells a sent, failed, declined and already settled email apart", async () => {
    const outcomes = [
      ["send", "sent"],
      ["send", "failed"],
      ["decline", "not_requested"],
      ["send", "not_available"],
    ] as const;
    const shown = [];
    for (const [label, email] of outcomes) {
      execute.mockClear();
      const view = await renderOwed({ email: true, invoice: false });
      view.press(label);
      await act(async () => action?.onSuccess({ data: { ...base, email } }));
      shown.push(view.notices().join("\n"));
      cleanup();
    }

    expect(shown).not.toContain("");
    expect(new Set(shown).size).toBe(outcomes.length);
  });

  test("shows a refusal and leaves the item owed", async () => {
    const view = await renderOwed({ email: true, invoice: false });
    view.press("send");
    await act(async () =>
      action?.onError({ error: { serverError: "Synthetic refusal" } })
    );

    expect(view.notices()).toEqual(["Synthetic refusal"]);
    expect(view.offered()).toEqual(["send", "decline"]);
  });
});
