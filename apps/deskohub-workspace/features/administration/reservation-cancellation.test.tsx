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
import assert from "node:assert/strict";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { formatMoney } from "@/shared/money/money";
import {
  submittedActionInput,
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
import type { ReservationChangeSubject } from "./reservation-change-subject";

type CancelAction = typeof import("./actions").cancelAdministrationReservation;
type CancelActionData = Awaited<ReturnType<CancelAction>>["data"];
const execute = mock<WorkspaceActionExecute>();

type ActionOptions = ReturnType<
  typeof workspaceActionCallbacks<CancelActionData>
>;

let actionOptions: ActionOptions | undefined;

mock.module("./actions", () => ({
  settleAdministrationReservationWithdrawal: mock(),
  cancelAdministrationReservation: mock(),
}));

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

beforeEach(() => {
  execute.mockClear();
  actionOptions = undefined;
  workspaceUseAction.mockReset();
  workspaceUseAction.mockImplementation(() => ({
    execute,
    isExecuting: false,
    result: {},
  }));
});

const withActionOptions = () => {
  workspaceUseAction.mockImplementation((_action, options) => {
    actionOptions = workspaceActionCallbacks(options, execute);
    return { execute, isExecuting: false, result: {} };
  });
};

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await unregisterWorkspaceComponentTestEnv();
});

const fixtureReservationId = "01980000-0000-7000-8000-00000000abcd";

/** A paid booking whose whole payment a cancellation leaves to return. */
const subject: ReservationChangeSubject = {
  customer: "Synthetic Customer",
  product: "Open Space",
  when: "June 1, 2099",
  paymentFacts: {
    funding: "paid",
    amounts: [
      {
        paid: { value: 45_000, exponent: 2, currency: "CZK" },
        returned: { value: 0, exponent: 2, currency: "CZK" },
        toReturn: { value: 45_000, exponent: 2, currency: "CZK" },
        dropped: { value: 0, exponent: 2, currency: "CZK" },
      },
    ],
    passEntry: null,
  },
};

const renderCancellation = async (
  props?: Partial<{
    canCancel: boolean;
    dotyposCancellation: {
      bookingUpdatedAt: string | null;
      asksCancelledInTime: boolean;
    } | null;
    reservationId: string;
    subject: ReservationChangeSubject;
    invoice: {
      invoiceNumber: string;
      state: "live" | "cancelled";
      customerNotice: "owed" | "not_owed";
    } | null;
  }>,
  locale: "cs-CZ" | "en-US" = "en-US"
) => {
  const { ReservationCancellation } = await import(
    "./reservation-cancellation"
  );
  const element = (current: typeof props) => (
    <RouteLocaleProvider locale={locale}>
      <ReservationCancellation
        canCancel={true}
        dotyposCancellation={null}
        invoice={null}
        reservationId={fixtureReservationId}
        subject={subject}
        {...current}
      />
    </RouteLocaleProvider>
  );
  const view = render(element(props));
  return {
    ...view,
    /** The page refreshed with these props. */
    refresh: (current: typeof props) => view.rerender(element(current)),
  };
};

const openDialog = async (view: ReturnType<typeof render>) => {
  await act(async () => {
    fireEvent.click(
      view.getAllByRole("button", { name: "Cancel reservation" })[0]
    );
  });
};

const submitDialog = async (view: ReturnType<typeof render>) => {
  await act(async () => {
    fireEvent.submit(
      within(view.getByRole("dialog")).getByRole("form", {
        name: "Cancel this reservation",
      })
    );
  });
};

describe("ReservationCancellation", () => {
  test("offers only the email choice and submits exact action args", async () => {
    withActionOptions();
    const view = await renderCancellation();
    await openDialog(view);

    const dialog = within(view.getByRole("dialog"));
    expect(dialog.getAllByRole("checkbox")).toHaveLength(1);
    expect(
      dialog
        .getByRole("button", { name: "Cancel reservation" })
        .hasAttribute("disabled")
    ).toBe(false);

    await submitDialog(view);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(submittedActionInput(execute.mock.calls)).toEqual({
      confirmedConsequences: { invoice: false, customerNotice: false },
      reservationId: fixtureReservationId,
      sendCancellationEmail: true,
    });
  });

  test("names the booking and its amounts, each currency on its own", async () => {
    const { paymentFacts } = subject;
    assert(paymentFacts, "Expected amounts");
    const returned = { value: 12_300, exponent: 2, currency: "EUR" };
    const view = await renderCancellation({
      subject: {
        ...subject,
        paymentFacts: {
          ...paymentFacts,
          amounts: paymentFacts.amounts.flatMap((amount) => [
            amount,
            { ...amount, returned },
          ]),
        },
      },
    });
    await openDialog(view);
    const dialog = within(view.getByRole("dialog"));
    for (const fact of [subject.customer, subject.product, subject.when]) {
      expect(dialog.getByText(fact)).toBeDefined();
    }
    expect(view.getByRole("dialog").textContent).toContain(
      formatMoney(returned, "en-US")
    );
  });

  test.each(["free", "pass", "unpaid"] as const)(
    "shows no amounts for a %s booking",
    async (funding) => {
      const view = await renderCancellation({
        subject: {
          ...subject,
          paymentFacts: { funding, amounts: [], passEntry: null },
        },
      });
      await openDialog(view);
      expect(view.getByRole("dialog").textContent).not.toContain("CZK");
    }
  );

  test("says the payment couldn't be read, and still cancels", async () => {
    withActionOptions();
    const view = await renderCancellation({
      subject: {
        ...subject,
        paymentFacts: { funding: "unavailable", amounts: [], passEntry: null },
      },
    });
    await openDialog(view);
    const dialog = within(view.getByRole("dialog"));
    expect(
      dialog.getByText(
        m.administrationReservationChangePaymentUnavailable(
          {},
          { locale: "en-US" }
        )
      )
    ).toBeDefined();
    expect(
      dialog.queryByText(
        m.administrationReservationChangeUnpaid({}, { locale: "en-US" })
      )
    ).toBeNull();

    await submitDialog(view);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test("still names the booking when an older backend reports no payment", async () => {
    const view = await renderCancellation({
      subject: { ...subject, paymentFacts: null },
    });
    await openDialog(view);
    const dialog = within(view.getByRole("dialog"));
    expect(dialog.getByText(subject.customer)).toBeDefined();
    expect(view.getByRole("dialog").textContent).not.toContain("CZK");
  });

  describe("a booking already cancelled in Dotypos", () => {
    const bookingUpdatedAt = "2026-12-20T10:00:00.123456Z";
    const finish = m.administrationReservationCancellationFinish(
      {},
      { locale: "en-US" }
    );
    const openFinish = async (asksCancelledInTime: boolean) => {
      withActionOptions();
      const view = await renderCancellation({
        dotyposCancellation: { bookingUpdatedAt, asksCancelledInTime },
      });
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: finish }));
      });
      return view;
    };

    test("is finished as staff saw it, without a question", async () => {
      const view = await openFinish(false);
      expect(
        within(view.getByRole("dialog")).queryAllByRole("radio")
      ).toHaveLength(0);

      await submitDialog(view);

      expect(submittedActionInput(execute.mock.calls)).toMatchObject({
        dotyposCancellation: { bookingUpdatedAt },
        sendCancellationEmail: true,
      });
    });

    test.each([
      [0, true],
      [1, false],
    ])(
      "is finished only with an answer when seen late (choice %d)",
      async (choice, cancelledInTime) => {
        const view = await openFinish(true);
        await submitDialog(view);
        expect(execute).not.toHaveBeenCalled();

        const radio = within(view.getByRole("dialog")).getAllByRole("radio")[
          choice
        ];
        await act(async () => {
          if (radio) fireEvent.click(radio);
        });
        await submitDialog(view);

        expect(submittedActionInput(execute.mock.calls)).toMatchObject({
          dotyposCancellation: { bookingUpdatedAt, cancelledInTime },
        });
      }
    );

    test("never turns into cancelling a booking restored while the dialog is open", async () => {
      const view = await openFinish(false);
      view.refresh({ dotyposCancellation: null });

      await submitDialog(view);

      expect(submittedActionInput(execute.mock.calls)).toMatchObject({
        dotyposCancellation: { bookingUpdatedAt },
      });
    });
  });

  test("submits the unchecked email checkbox when the operator opts out", async () => {
    withActionOptions();
    const view = await renderCancellation();
    await openDialog(view);

    fireEvent.click(
      within(view.getByRole("dialog")).getByRole("checkbox", {
        name: "Send a cancellation email to the customer",
      })
    );

    await submitDialog(view);
    expect(submittedActionInput(execute.mock.calls)).toEqual({
      confirmedConsequences: { invoice: false, customerNotice: false },
      reservationId: fixtureReservationId,
      sendCancellationEmail: false,
    });
  });

  test("renders the failure email-outcome notice and closes the dialog", async () => {
    withActionOptions();
    const view = await renderCancellation();
    await openDialog(view);

    await submitDialog(view);
    act(() => {
      actionOptions?.onSuccess({
        data: { outcome: "cancelled", email: "failed", invoice: null },
      });
    });

    expect(
      view.getByText(
        "Reservation cancelled, but the cancellation email could not be sent."
      )
    ).toBeDefined();
    expect(
      view.queryByRole("form", { name: "Cancel this reservation" })
    ).toBeNull();
  });

  test("speaks Czech on a Czech route, including the outcome", async () => {
    withActionOptions();
    const view = await renderCancellation({}, "cs-CZ");
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Zrušit rezervaci" }));
    });

    const dialog = within(view.getByRole("dialog"));
    expect(dialog.getByText("Zrušit tuto rezervaci?")).toBeDefined();
    expect(
      dialog.getByRole("checkbox", {
        name: "Poslat zákazníkovi e-mail o zrušení",
      })
    ).toBeDefined();
    await act(async () => {
      fireEvent.submit(
        dialog.getByRole("form", { name: "Zrušit tuto rezervaci" })
      );
    });
    expect(execute).toHaveBeenCalledTimes(1);

    act(() => {
      actionOptions?.onSuccess({
        data: { outcome: "cancelled", email: "sent", invoice: null },
      });
    });
    expect(
      view.getByText("Rezervace byla zrušena a zákazník dostal e-mail.")
    ).toBeDefined();
  });

  test("keeps the dialog open and explains a refused or interrupted cancellation", async () => {
    withActionOptions();
    const view = await renderCancellation();
    await openDialog(view);
    await submitDialog(view);
    const dialog = within(view.getByRole("dialog"));

    act(() => {
      actionOptions?.onError({
        error: { serverError: "Synthetic refusal from the server." },
      });
    });
    expect(dialog.getByRole("alert").textContent).toBe(
      "Synthetic refusal from the server."
    );

    act(() => {
      actionOptions?.onError({ error: {} });
    });
    expect(dialog.getByRole("alert").textContent).toBe(
      m.administrationReservationCancellationFailed({}, { locale: "en-US" })
    );

    act(() => {
      actionOptions?.onTransportError();
    });
    expect(dialog.getByRole("alert").textContent).toBe(
      m.administrationReservationCancellationInterrupted(
        {},
        { locale: "en-US" }
      )
    );

    act(() => {
      actionOptions?.onSuccess({ data: undefined });
    });
    expect(view.getByRole("dialog")).toBeDefined();
    expect(view.queryByRole("status")).toBeNull();
  });

  const invoiceWarning = (invoiceNumber: string) =>
    m.administrationReservationCancellationInvoiceWarning(
      { invoiceNumber },
      { locale: "en-US" }
    );
  const noticeWarning =
    m.administrationReservationCancellationInvoiceNoticeWarning(
      {},
      { locale: "en-US" }
    );

  test.each([
    { customerNotice: "not_owed" as const },
    { customerNotice: "owed" as const },
  ])(
    "warns that the live invoice is cancelled too and confirms what it warned about (notice $customerNotice)",
    async ({ customerNotice }) => {
      withActionOptions();
      const view = await renderCancellation({
        invoice: { invoiceNumber: "2026000007", state: "live", customerNotice },
      });
      await openDialog(view);
      const dialog = within(view.getByRole("dialog"));

      expect(dialog.queryByText(invoiceWarning("2026000007"))).not.toBeNull();
      expect(dialog.queryByText(noticeWarning) !== null).toBe(
        customerNotice === "owed"
      );

      await submitDialog(view);
      expect(submittedActionInput(execute.mock.calls)).toMatchObject({
        confirmedConsequences: {
          invoice: true,
          customerNotice: customerNotice === "owed",
        },
      });
    }
  );

  test("shows no invoice warning for an invoice that is already cancelled", async () => {
    withActionOptions();
    const view = await renderCancellation({
      invoice: {
        invoiceNumber: "2026000007",
        state: "cancelled",
        customerNotice: "owed",
      },
    });
    await openDialog(view);
    const dialog = within(view.getByRole("dialog"));

    expect(dialog.queryByText(invoiceWarning("2026000007"))).toBeNull();
    expect(dialog.queryByText(noticeWarning)).toBeNull();
    await submitDialog(view);
    expect(submittedActionInput(execute.mock.calls)).toMatchObject({
      confirmedConsequences: { invoice: false, customerNotice: false },
    });
  });

  test("refreshes the page after a refusal so the current invoice warning shows", async () => {
    withActionOptions();
    workspaceRouterRefresh.mockClear();
    const view = await renderCancellation();
    await openDialog(view);
    await submitDialog(view);

    act(() => {
      actionOptions?.onError({
        error: {
          serverError:
            m.administrationReservationCancellationErrorConfirmationStale(
              {},
              { locale: "en-US" }
            ),
        },
      });
    });

    expect(workspaceRouterRefresh).toHaveBeenCalled();
    expect(view.getByRole("dialog")).toBeDefined();
  });
});
