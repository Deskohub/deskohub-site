import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  AdministrationCorrectiveDocumentId,
  AdministrationInvoiceId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api";
import { m } from "@/features/administration/i18n";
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
import type { InvoiceCancellationPreview } from "./invoice-cancellation-preview";

// react-dom decides how to synthesize change events while it is evaluated, so
// the DOM environment must exist before @testing-library/react loads.
registerWorkspaceComponentTestEnv();

const previewAction = mock();
const cancelAction = mock();
const creditAction = mock();
mock.module("./actions", () => ({
  previewAdministrationInvoiceCancellation: previewAction,
  cancelAdministrationInvoice: cancelAction,
  creditAdministrationInvoice: creditAction,
}));

const { act, cleanup, fireEvent, render, within } = await import(
  "@testing-library/react"
);
const { RouteLocaleProvider } = await import("@/shared/i18n/route-locale");
const { InvoiceCancellation } = await import("./invoice-cancellation-dialog");

type CancelAction = typeof import("./actions").cancelAdministrationInvoice;
type CancelResult = Awaited<ReturnType<CancelAction>>["data"];
type CreditAction = typeof import("./actions").creditAdministrationInvoice;
type CreditResult = Awaited<ReturnType<CreditAction>>["data"];

const executePreview = mock<WorkspaceActionExecute>();
const executeCancel = mock<WorkspaceActionExecute>();
const executeCredit = mock<WorkspaceActionExecute>();
let previewCallbacks:
  | ReturnType<typeof workspaceActionCallbacks<InvoiceCancellationPreview>>
  | undefined;
let cancelCallbacks:
  | ReturnType<typeof workspaceActionCallbacks<CancelResult>>
  | undefined;
let creditCallbacks:
  | ReturnType<typeof workspaceActionCallbacks<CreditResult>>
  | undefined;

beforeEach(() => {
  executePreview.mockClear();
  executeCancel.mockClear();
  executeCredit.mockClear();
  previewCallbacks = undefined;
  cancelCallbacks = undefined;
  creditCallbacks = undefined;
  workspaceRouterRefresh.mockClear();
  workspaceUseAction.mockReset();
  workspaceUseAction.mockImplementation((action, options) => {
    if (action === previewAction) {
      previewCallbacks = workspaceActionCallbacks(options, executePreview);
      return { execute: executePreview, isExecuting: false };
    }
    if (action === creditAction) {
      creditCallbacks = workspaceActionCallbacks(options, executeCredit);
      return { execute: executeCredit, isExecuting: false };
    }
    cancelCallbacks = workspaceActionCallbacks(options, executeCancel);
    return { execute: executeCancel, isExecuting: false };
  });
});

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const locale = "en-US" as const;
const invoiceId = AdministrationInvoiceId.make(
  "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb21"
);
const invoiceNumber = "2026000001";
const reservationId = AdministrationWorkspaceReservationId.make(
  "01980000-0000-7000-8000-00000000abcd"
);

const livePreview = ({
  sent,
  reservation,
  passStaysActive = null,
}: {
  readonly sent: boolean;
  readonly reservation: boolean;
  readonly passStaysActive?: "entry-pack" | "unlimited" | null;
}): InvoiceCancellationPreview => ({
  state: "live",
  invoiceNumber,
  customerNotice: sent ? "owed" : "not_owed",
  reservation: reservation
    ? {
        reservationId,
        label: "Open space, 30 Sept 2026",
      }
    : null,
  passStaysActive,
});

const sentWarning = m.accountingInvoiceCancelSentWarning(
  { invoiceNumber },
  { locale }
);
const reservationWarning = m.accountingInvoiceCancelReservationWarning(
  { reservation: "Open space, 30 Sept 2026" },
  { locale }
);
const reservationEffects = m.administrationReservationCancellationDescription(
  {},
  { locale }
);
const emailCheckbox = m.administrationReservationCancellationSendEmail(
  {},
  { locale }
);
const submitLabel = m.accountingInvoiceCancelSubmit({}, { locale });

const renderCancellation = (onCancelled = mock()) => {
  const view = render(
    <RouteLocaleProvider locale={locale}>
      <InvoiceCancellation
        invoiceId={invoiceId}
        invoiceNumber={invoiceNumber}
        onCancelled={onCancelled}
        placement="row"
      />
    </RouteLocaleProvider>
  );
  return { view, onCancelled };
};

/** Opens the dialog and answers its plan read with `preview`. */
const openWith = async (
  view: ReturnType<typeof render>,
  preview: InvoiceCancellationPreview
) => {
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: m.accountingInvoiceCancelLabel({ invoiceNumber }, { locale }),
      })
    );
  });
  expect(executePreview).toHaveBeenCalledWith({ invoiceId });
  await act(async () => {
    previewCallbacks?.onSuccess({ data: preview });
  });
  return within(view.getByRole("dialog"));
};

const submit = async (dialog: ReturnType<typeof within>) => {
  await act(async () => {
    fireEvent.submit(
      dialog.getByRole("form", {
        name: m.accountingInvoiceCancelFormLabel({}, { locale }),
      })
    );
  });
};

describe("InvoiceCancellation", () => {
  test.each([
    { sent: false, reservation: false },
    { sent: true, reservation: false },
    { sent: false, reservation: true },
    { sent: true, reservation: true },
  ])(
    "shows exactly the warnings the plan calls for and submits them (sent $sent, reservation $reservation)",
    async ({ sent, reservation }) => {
      const { view } = renderCancellation();
      const dialog = await openWith(view, livePreview({ sent, reservation }));

      expect(dialog.queryByText(sentWarning) !== null).toBe(sent);
      expect(dialog.queryByText(reservationWarning) !== null).toBe(reservation);
      expect(dialog.queryByText(reservationEffects) !== null).toBe(reservation);
      expect(
        dialog.queryByRole("checkbox", { name: emailCheckbox }) !== null
      ).toBe(reservation);
      expect(dialog.queryAllByRole("checkbox")).toHaveLength(
        reservation ? 1 : 0
      );

      await submit(dialog);

      expect(executeCancel).toHaveBeenCalledTimes(1);
      expect(executeCancel.mock.calls[0]?.[0]).toEqual({
        invoiceId,
        confirmedCustomerNotice: sent,
        ...(reservation && {
          reservation: {
            sendCancellationEmail: true,
          },
        }),
      });
    }
  );

  test.each([{ sent: false }, { sent: true }])(
    "submits the operator's email choice with the reservation confirmation (sent $sent)",
    async ({ sent }) => {
      const { view } = renderCancellation();
      const dialog = await openWith(
        view,
        livePreview({ sent, reservation: true })
      );
      const submitButton = dialog.getByRole("button", { name: submitLabel });
      expect(submitButton.hasAttribute("disabled")).toBe(false);

      fireEvent.click(dialog.getByRole("checkbox", { name: emailCheckbox }));
      await submit(dialog);

      expect(executeCancel.mock.calls[0]?.[0]).toEqual({
        invoiceId,
        confirmedCustomerNotice: sent,
        reservation: {
          sendCancellationEmail: false,
        },
      });
    }
  );

  test.each([
    { passStaysActive: null },
    { passStaysActive: "entry-pack" },
    { passStaysActive: "unlimited" },
  ] as const)(
    "warns only about the active pass the invoice bills ($passStaysActive)",
    async ({ passStaysActive }) => {
      const { view } = renderCancellation();
      const dialog = await openWith(
        view,
        livePreview({ sent: false, reservation: false, passStaysActive })
      );

      for (const [product, warning] of [
        ["entry-pack", m.accountingInvoiceCancelEntryPackWarning],
        ["unlimited", m.accountingInvoiceCancelUnlimitedWarning],
      ] as const)
        expect(dialog.queryByText(warning({}, { locale })) !== null).toBe(
          product === passStaysActive
        );

      await submit(dialog);

      // The pass needs no confirmation: cancelling leaves it untouched.
      expect(executeCancel.mock.calls[0]?.[0]).toEqual({
        invoiceId,
        confirmedCustomerNotice: false,
      });
    }
  );

  test("dismissing the dialog cancels nothing", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(
      view,
      livePreview({ sent: true, reservation: true })
    );

    await act(async () => {
      fireEvent.click(
        dialog.getByRole("button", {
          name: m.accountingInvoiceCancelKeep({}, { locale }),
        })
      );
    });

    expect(view.queryByRole("dialog")).toBeNull();
    expect(executeCancel).not.toHaveBeenCalled();
  });

  test("shows a refusal in the mounted alert, reads the warnings again and refreshes the page", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(
      view,
      livePreview({ sent: false, reservation: false })
    );
    const alert = dialog.getByRole("alert");
    expect(alert.textContent).toBe("");
    executePreview.mockClear();
    const refusal = m.accountingInvoiceCancelErrorConfirmationStale(
      {},
      { locale }
    );

    await submit(dialog);
    await act(async () => {
      cancelCallbacks?.onError({ error: { serverError: refusal } });
    });
    expect(dialog.getByRole("alert").textContent).toBe(refusal);
    expect(executePreview).toHaveBeenCalledWith({ invoiceId });
    expect(workspaceRouterRefresh).toHaveBeenCalled();

    // The re-read plan now owes the customer a notice: the dialog shows it.
    await act(async () => {
      previewCallbacks?.onSuccess({
        data: livePreview({ sent: true, reservation: false }),
      });
    });
    expect(dialog.queryByText(sentWarning)).not.toBeNull();
    // The same mounted region keeps the refusal while the warnings change.
    expect(dialog.getByRole("alert")).toBe(alert);
    expect(alert.textContent).toBe(refusal);
  });

  test("closes and reports the outcome once the invoice is cancelled", async () => {
    const { view, onCancelled } = renderCancellation();
    const dialog = await openWith(
      view,
      livePreview({ sent: false, reservation: true })
    );
    await submit(dialog);

    await act(async () => {
      cancelCallbacks?.onSuccess({
        data: {
          outcome: "cancelled",
          correctiveDocumentNumber: "WS-OD-2026-000001",
          reservationId,
          reservationEmail: "failed",
        },
      });
    });

    expect(view.queryByRole("dialog")).toBeNull();
    expect(onCancelled).toHaveBeenCalledWith(
      m.accountingInvoiceCancelSucceededReservationEmailFailed(
        { correctiveDocumentNumber: "WS-OD-2026-000001" },
        { locale }
      )
    );
    expect(workspaceRouterRefresh).toHaveBeenCalled();
  });

  test("offers no submit for an invoice cancelled meanwhile", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(view, { state: "cancelled" });

    expect(
      dialog.queryByText(
        m.accountingInvoiceCancelAlreadyCancelled({}, { locale })
      )
    ).not.toBeNull();
    expect(dialog.queryByRole("button", { name: submitLabel })).toBeNull();
    expect(workspaceRouterRefresh).toHaveBeenCalled();
  });

  test("defaults to partial credit note prefilled with the suggested refund amount and submits creditAdministrationInvoice", async () => {
    const { onCancelled, view } = renderCancellation();
    const dialog = await openWith(view, {
      ...livePreview({ sent: true, reservation: false }),
      total: "1000.00",
      currency: "CZK",
      creditedAmount: "0.00",
      remainingAmount: "1000.00",
      partialCreditAllowed: true,
      suggestedCreditAmount: "250.00",
    });

    expect(
      dialog.getByRole("heading", {
        name: m.accountingInvoicePartialCreditTitle(
          { invoiceNumber: "2026000001" },
          { locale }
        ),
      })
    ).toBeDefined();

    // Toggling to Full cancellation switches the dialog heading to Cancel invoice.
    fireEvent.click(
      dialog.getByRole("button", {
        name: m.accountingInvoiceCreditModeFull({}, { locale }),
      })
    );
    expect(
      dialog.getByRole("heading", {
        name: m.accountingInvoiceCancelTitle(
          { invoiceNumber: "2026000001" },
          { locale }
        ),
      })
    ).toBeDefined();
    fireEvent.click(
      dialog.getByRole("button", {
        name: m.accountingInvoiceCreditModePartial({}, { locale }),
      })
    );

    const amountInput = dialog.getByLabelText(
      m.accountingInvoiceCreditAmountLabel({ currency: "CZK" }, { locale })
    );
    if (!(amountInput instanceof HTMLInputElement)) {
      throw new Error("Expected partial credit amount input");
    }
    expect(amountInput.value).toBe("250.00");

    fireEvent.click(
      dialog.getByRole("button", {
        name: m.accountingInvoiceCreditSubmit({}, { locale }),
      })
    );

    expect(executeCredit).toHaveBeenCalledWith({
      invoiceId,
      amount: "250.00",
      confirmedCustomerNotice: true,
      requestId: expect.any(String),
    });
    expect(executeCancel).not.toHaveBeenCalled();

    act(() => {
      creditCallbacks?.onSuccess?.({
        data: {
          outcome: "credited",
          correctiveDocumentNumber: "WS-OD-2026-000009",
          creditNoteId: AdministrationCorrectiveDocumentId.make(
            "01980000-0000-7000-8000-000000000009"
          ),
        },
      });
    });

    expect(view.queryByRole("dialog")).toBeNull();
    expect(onCancelled).toHaveBeenCalledWith(
      m.accountingInvoiceCreditSucceeded(
        { correctiveDocumentNumber: "WS-OD-2026-000009" },
        { locale }
      )
    );
    expect(workspaceRouterRefresh).toHaveBeenCalled();
  });

  test("defaults to full cancellation when partial credit notes are allowed without a suggested refund and submits cancelAdministrationInvoice", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(view, {
      ...livePreview({ sent: false, reservation: false }),
      total: "990.00",
      currency: "CZK",
      creditedAmount: "0.00",
      remainingAmount: "990.00",
      partialCreditAllowed: true,
      suggestedCreditAmount: null,
    });

    const form = dialog.getByRole("form", {
      name: m.accountingInvoiceCancelFormLabel({}, { locale }),
    });
    const submitButton = form.querySelector('button[type="submit"]');
    if (!(submitButton instanceof HTMLButtonElement)) {
      throw new Error("Expected submit button");
    }
    expect(submitButton.textContent).toBe(submitLabel);
    expect(
      dialog
        .getByRole("button", {
          name: m.accountingInvoiceCreditModeFull({}, { locale }),
          pressed: true,
        })
        .getAttribute("type")
    ).toBe("button");

    await submit(dialog);

    expect(executeCancel).toHaveBeenCalledTimes(1);
    expect(executeCredit).not.toHaveBeenCalled();
  });

  test("submits optional accounting event date for both full cancellation and partial credit, and omits it when left blank", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(view, {
      ...livePreview({ sent: false, reservation: false }),
      total: "1000.00",
      currency: "CZK",
      creditedAmount: "0.00",
      remainingAmount: "1000.00",
      partialCreditAllowed: true,
      suggestedCreditAmount: null,
      invoiceIssuedOn: "2026-12-01",
    });

    const eventDateInput = dialog.getByLabelText(
      m.accountingInvoiceEventDateLabel({}, { locale })
    );
    if (!(eventDateInput instanceof HTMLInputElement)) {
      throw new Error("Expected event date input");
    }
    expect(eventDateInput.value).toBe("");

    // Enter a valid Prague date in ISO format -> DateInput commits canonical YYYY-MM-DD
    fireEvent.change(eventDateInput, { target: { value: "2026-12-15" } });
    fireEvent.blur(eventDateInput);

    await submit(dialog);
    expect(executeCancel).toHaveBeenCalledWith({
      invoiceId,
      confirmedCustomerNotice: false,
      eventDate: "2026-12-15",
    });

    // Switch to partial credit mode and submit with the same event date
    fireEvent.click(
      dialog.getByRole("button", {
        name: m.accountingInvoiceCreditModePartial({}, { locale }),
      })
    );
    const amountInput = dialog.getByLabelText(
      m.accountingInvoiceCreditAmountLabel({ currency: "CZK" }, { locale })
    );
    fireEvent.change(amountInput, { target: { value: "200.00" } });
    await submit(dialog);
    expect(executeCredit).toHaveBeenCalledWith({
      invoiceId,
      amount: "200.00",
      confirmedCustomerNotice: false,
      eventDate: "2026-12-15",
      requestId: expect.any(String),
    });
  });

  test("blocks submission when the entered accounting event date is before the invoice issue date or in the future, and commits without blur", async () => {
    const { view } = renderCancellation();
    const dialog = await openWith(view, {
      ...livePreview({ sent: false, reservation: false }),
      total: "1000.00",
      currency: "CZK",
      creditedAmount: "0.00",
      remainingAmount: "1000.00",
      partialCreditAllowed: false,
      suggestedCreditAmount: null,
      invoiceIssuedOn: "2026-12-20",
    });

    const eventDateInput = dialog.getByLabelText(
      m.accountingInvoiceEventDateLabel({}, { locale })
    );
    fireEvent.change(eventDateInput, { target: { value: "2026-12-19" } });
    fireEvent.blur(eventDateInput);
    await submit(dialog);
    expect(executeCancel).not.toHaveBeenCalled();

    fireEvent.change(eventDateInput, { target: { value: "2099-01-01" } });
    fireEvent.blur(eventDateInput);
    await submit(dialog);
    expect(executeCancel).not.toHaveBeenCalled();

    // Valid date typed without blurring is committed on submit via DateInput's submit guard
    fireEvent.change(eventDateInput, { target: { value: "2026-12-21" } });
    await submit(dialog);
    expect(executeCancel).toHaveBeenCalledWith({
      invoiceId,
      confirmedCustomerNotice: false,
      eventDate: "2026-12-21",
    });
  });
});
