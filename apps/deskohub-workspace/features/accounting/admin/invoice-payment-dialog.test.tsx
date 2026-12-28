import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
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
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { invoiceAdministrationDetail } from "./invoice-detail.test-utils";

// react-dom decides how to synthesize change events while it is evaluated, so
// the DOM environment must exist before @testing-library/react loads.
registerWorkspaceComponentTestEnv();

const locale = "en-US";
// The real request-locale module reads the route locale from next/root-params.
mock.module("next/root-params", () => ({ locale: async () => locale }));
const markAdministrationInvoicePaid = mock();
mock.module("./actions", () => ({
  archiveAdministrationInvoice: mock(),
  cancelAdministrationInvoice: mock(),
  creditAdministrationInvoice: mock(),
  markAdministrationInvoicePaid,
  previewAdministrationInvoiceCancellation: mock(),
  retryAdministrationInvoice: mock(),
}));

const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);
const { m } = await import("@/features/administration/i18n");
const { formatInvoiceTotal, InvoiceSettlement } = await import(
  "@/features/accounting/invoice-settlement"
);
const { invoiceVariableSymbolSchema } = await import(
  "@/features/accounting/manual-invoice"
);
const { getCurrentWorkspaceDate } = await import(
  "@/features/reservation/reservation-date"
);
const { RouteLocaleProvider } = await import("@/shared/i18n/route-locale");
const { InvoiceDetailActions } = await import("./invoice-detail");

const execute = mock<WorkspaceActionExecute>();
let submitted: ReturnType<typeof workspaceActionCallbacks>[] = [];

beforeEach(() => {
  submitted = [];
  execute.mockClear();
  workspaceRouterRefresh.mockClear();
  workspaceUseAction.mockImplementation((action, options) => {
    if (action !== markAdministrationInvoicePaid) {
      return { execute: mock(), isExecuting: false };
    }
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

const overdue = invoiceAdministrationDetail({
  paymentStatus: "overdue",
  settlement: InvoiceSettlement.PaymentRequested({
    dueDate: plainDateStringSchema.make("2026-09-01"),
    variableSymbol: invoiceVariableSymbolSchema.make("2026000001"),
  }),
});
const renderActions = (invoice = overdue, remainingAmountLabel?: string) =>
  render(
    <RouteLocaleProvider locale={locale}>
      <InvoiceDetailActions
        invoice={invoice}
        remainingAmountLabel={remainingAmountLabel}
      />
    </RouteLocaleProvider>
  );
type View = ReturnType<typeof renderActions>;
const openButton = (view: View) =>
  view.queryByRole("button", {
    name: m.accountingInvoiceMarkPaid({}, { locale }),
  });
const openDialog = (view: View) => {
  fireEvent.click(elementOf(openButton(view), HTMLButtonElement));
  return elementOf(
    view.getByRole("dialog").querySelector("form"),
    HTMLFormElement
  );
};
const choosePaymentDate = (view: View, value: string) => {
  const field = view.getByRole("combobox");
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};

test("submits today in Prague by default, reports the payment and refreshes", async () => {
  const view = renderActions();
  const form = openDialog(view);

  await act(async () => fireEvent.submit(form));
  expect(execute).toHaveBeenCalledWith({
    invoiceId: overdue.id,
    paidOn: getCurrentWorkspaceDate().toString(),
  });

  await act(async () => submitted[0]?.onSuccess({ data: undefined }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("status").textContent).toBe(
    m.accountingInvoiceMarkPaidSucceeded({}, { locale })
  );
  expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
});

test("submits the chosen past date and never a future one", async () => {
  const view = renderActions();
  const form = openDialog(view);
  const tomorrow = getCurrentWorkspaceDate().add({ days: 1 }).toString();

  choosePaymentDate(view, tomorrow);
  await act(async () => fireEvent.submit(form));
  expect(execute).not.toHaveBeenCalledWith({
    invoiceId: overdue.id,
    paidOn: tomorrow,
  });

  execute.mockClear();
  choosePaymentDate(view, "2026-09-10");
  await act(async () => fireEvent.submit(form));
  expect(execute).toHaveBeenCalledWith({
    invoiceId: overdue.id,
    paidOn: "2026-09-10",
  });
});

test("keeps the dialog open with the server's refusal", async () => {
  const view = renderActions();
  const form = openDialog(view);
  await act(async () => fireEvent.submit(form));

  await act(async () =>
    submitted[0]?.onError({ error: { serverError: "Already paid." } })
  );

  expect(view.getByRole("dialog").textContent).toContain("Already paid.");
  expect(workspaceRouterRefresh).not.toHaveBeenCalled();
});

test.each([
  {
    invoice: "a paid invoice",
    overrides: {
      settlement: InvoiceSettlement.Paid({
        paidOn: plainDateStringSchema.make("2026-09-10"),
        variableSymbol: null,
      }),
    },
  },
  {
    invoice: "an invoice with nothing due",
    overrides: {
      settlement: InvoiceSettlement.NothingDue({ statedDueDate: null }),
    },
  },
])("offers no payment on $invoice", ({ overrides }) => {
  expect(openButton(renderActions({ ...overdue, ...overrides }))).toBeNull();
});

test("notes the remaining balance in the mark-as-paid dialog when partial credits exist", async () => {
  const { correctiveDocumentIdSchema } = await import(
    "@deskohub/workspace-domain/features/accounting/corrective-document"
  );
  const { testEmailAddress } = await import("@deskohub/test-email");
  const partiallyCredited = invoiceAdministrationDetail({
    total: "1000.00",
    creditedAmount: "300.00",
    remainingAmount: "700.00",
    paymentStatus: "overdue",
    settlement: InvoiceSettlement.PaymentRequested({
      dueDate: plainDateStringSchema.make("2026-09-01"),
      variableSymbol: invoiceVariableSymbolSchema.make("2026000001"),
    }),
    partialCredits: [
      {
        id: correctiveDocumentIdSchema.make(
          "01980000-0000-7000-8000-000000000099"
        ),
        documentNumber: "WS-OD-2026-000001",
        issuedAt: "2026-08-22T10:00:00.000Z",
        creditedAmount: "300.00",
        currency: "CZK",
        cause: "partial_credit",
        source: "admin-ui",
        actor: testEmailAddress("invoice-payment-operator"),
        pdfUrl:
          "/admin/invoices/01980000-0000-7000-8000-000000000042/credit-notes/01980000-0000-7000-8000-000000000099/pdf",
        notices: {
          customer: "accepted",
          internal: "accepted",
          needsAttention: false,
        },
      },
    ],
  });
  const remainingAmountLabel = formatInvoiceTotal(
    { amount: "700.00", currency: "CZK" },
    locale
  );
  const view = renderActions(partiallyCredited, remainingAmountLabel);
  openDialog(view);

  expect(view.getByRole("dialog").textContent).toContain(remainingAmountLabel);
  expect(view.getByRole("dialog").textContent).toContain(
    m.accountingInvoiceMarkPaidRemainingNote(
      { remainingAmount: remainingAmountLabel },
      { locale }
    )
  );
});
