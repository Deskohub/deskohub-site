import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { AdministrationInvoiceId } from "@deskohub/workspace-admin-api";
import { correctiveDocumentIdSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { ReactElement, ReactNode } from "react";
import { invoiceVariableSymbolSchema } from "@/features/accounting/manual-invoice";
import { administrationHref } from "@/features/administration/administration-href";
import type { Locale } from "@/features/i18n";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type {
  InvoiceAdministrationCancellation,
  InvoiceAdministrationDetail,
} from "./invoice-administration.service";
import { invoiceAdministrationDetail } from "./invoice-detail.test-utils";

const locale = "en-US";
let detail = invoiceAdministrationDetail();
const loadInvoiceAdministrationDetail = mock((_invoiceId: string) =>
  Promise.resolve(detail)
);
type ChainLink = { readonly id: string; readonly invoiceNumber: string } | null;
let chain: { replaces: ChainLink; replacedBy: ChainLink } = {
  replaces: null,
  replacedBy: null,
};
const loadInvoiceAdministrationChainLinks = mock(
  (_invoice: InvoiceAdministrationDetail) => Promise.resolve(chain)
);

// The real request-locale module reads the route locale from next/root-params.
mock.module("next/root-params", () => ({ locale: async () => locale }));
const invoiceActions = await import("./actions");
mock.module("./actions", () => ({
  ...invoiceActions,
  retryAdministrationInvoice: mock(),
  previewAdministrationInvoiceCancellation: mock(),
  cancelAdministrationInvoice: mock(),
  archiveAdministrationInvoice: mock(),
  markAdministrationInvoicePaid: mock(),
}));
const invoicePageData = await import("./page-data.server");
mock.module("./page-data.server", () => ({
  ...invoicePageData,
  loadInvoiceAdministrationDetail,
  loadInvoiceAdministrationChainLinks,
}));
const requestLocale = await import("@/features/i18n/server/request-locale");
mock.module("@/features/i18n/server/request-locale", () => ({
  ...requestLocale,
  getRequestLocale: () => Promise.resolve(locale),
}));

// react-dom decides how to synthesize events while it is evaluated, so the
// DOM environment must exist before @testing-library/react loads.
registerWorkspaceComponentTestEnv();

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { formatInvoiceTotal, InvoiceSettlement } = await import(
  "@/features/accounting/invoice-settlement"
);
const { m } = await import("@/features/administration/i18n");
const { RouteLocaleProvider } = await import("@/shared/i18n/route-locale");
const { InvoiceAdministrationDetailScreen } = await import(
  "./invoice-detail-screen"
);

type DetailContentProps = {
  readonly locale: Locale;
  readonly params: Promise<{ readonly invoiceId: string }>;
};
type DetailContent = (props: DetailContentProps) => Promise<ReactNode>;

/** Resolves the screen's suspended content the way the server renders it. */
const detailElement = async (invoice: InvoiceAdministrationDetail) => {
  detail = invoice;
  const screen = await InvoiceAdministrationDetailScreen({
    params: Promise.resolve({ invoiceId: invoice.id }),
  });
  const content: ReactElement<DetailContentProps, DetailContent> =
    screen.props.children;
  return (
    <RouteLocaleProvider locale={locale}>
      {await content.type(content.props)}
    </RouteLocaleProvider>
  );
};

const renderDetail = async (invoice: InvoiceAdministrationDetail) =>
  render(await detailElement(invoice));

const definition = (
  view: Awaited<ReturnType<typeof renderDetail>>,
  term: string
) =>
  Array.from(view.container.querySelectorAll("dt")).find(
    (element) => element.textContent === term
  )?.nextElementSibling?.textContent;

describe("InvoiceAdministrationDetailScreen", () => {
  beforeAll(() => {
    workspaceUseAction.mockImplementation(() => ({
      execute: mock(),
      isExecuting: false,
    }));
  });
  afterEach(() => {
    cleanup();
    loadInvoiceAdministrationDetail.mockClear();
    chain = { replaces: null, replacedBy: null };
  });
  afterAll(async () => {
    workspaceUseAction.mockReset();
    await unregisterWorkspaceComponentTestEnv();
  });

  test("loads the requested invoice and shows its PDF, delivery, and provenance", async () => {
    const invoice = invoiceAdministrationDetail({ actor: "Ada Admin" });

    const view = await renderDetail(invoice);

    expect(loadInvoiceAdministrationDetail).toHaveBeenCalledWith(invoice.id);
    expect(
      view.getByRole("heading", { level: 1, name: invoice.invoiceNumber })
    ).toBeDefined();
    const pdf = view.getByTitle(
      m.accountingInvoiceDetailPdfTitle(
        { invoiceNumber: invoice.invoiceNumber },
        { locale }
      )
    );
    expect(pdf.getAttribute("src")).toBe(
      `/en-US/admin/invoices/${invoice.id}/pdf`
    );
    expect(
      definition(view, m.accountingInvoiceDetailActor({}, { locale }))
    ).toBe("Ada Admin");
    expect(
      view.getByText(
        m.accountingInvoiceDeliveryAudienceInternal({}, { locale })
      )
    ).toBeDefined();
  });

  test("shows the due date only while payment is requested and no payment date", async () => {
    const view = await renderDetail(
      invoiceAdministrationDetail({
        settlement: InvoiceSettlement.PaymentRequested({
          dueDate: plainDateStringSchema.make("2026-09-01"),
          variableSymbol: invoiceVariableSymbolSchema.make("2026000042"),
        }),
      })
    );

    expect(
      definition(view, m.accountingInvoiceDetailDueDate({}, { locale }))
    ).toBeDefined();
    expect(
      definition(view, m.accountingInvoiceDetailPaidOn({}, { locale }))
    ).toBeUndefined();
  });

  test("loads the PDF again once the invoice is marked as paid", async () => {
    const invoice = invoiceAdministrationDetail({
      settlement: InvoiceSettlement.PaymentRequested({
        dueDate: plainDateStringSchema.make("2026-09-01"),
        variableSymbol: invoiceVariableSymbolSchema.make("2026000042"),
      }),
    });
    const view = await renderDetail(invoice);
    const pdf = () => view.container.querySelector("iframe");
    const unpaidPdf = pdf();

    view.rerender(await detailElement(invoice));
    expect(pdf()).toBe(unpaidPdf);

    view.rerender(
      await detailElement({
        ...invoice,
        settlement: InvoiceSettlement.Paid({
          paidOn: plainDateStringSchema.make("2026-08-20"),
          variableSymbol: null,
        }),
      })
    );
    expect(pdf()).not.toBeNull();
    expect(pdf()).not.toBe(unpaidPdf);
  });

  test("shows remaining balance and payment controls together for a partially credited invoice before and after payment", async () => {
    const partialCredits = [
      {
        id: correctiveDocumentIdSchema.make(
          "01980000-0000-7000-8000-000000000099"
        ),
        documentNumber: "WS-OD-2026-000001",
        issuedAt: "2026-08-22T10:00:00.000Z",
        creditedAmount: "300.00",
        currency: "CZK",
        cause: "partial_credit" as const,
        source: "admin-ui" as const,
        actor: testEmailAddress("invoice-detail-operator"),
        pdfUrl:
          "/admin/invoices/01980000-0000-7000-8000-000000000042/credit-notes/01980000-0000-7000-8000-000000000099/pdf",
        notices: {
          customer: "accepted" as const,
          internal: "accepted" as const,
          needsAttention: false,
        },
      },
    ];
    const unpaid = invoiceAdministrationDetail({
      total: "1000.00",
      creditedAmount: "300.00",
      remainingAmount: "700.00",
      partialCredits,
      paymentStatus: "overdue",
      settlement: InvoiceSettlement.PaymentRequested({
        dueDate: plainDateStringSchema.make("2026-09-01"),
        variableSymbol: invoiceVariableSymbolSchema.make("2026000042"),
      }),
    });
    const view = await renderDetail(unpaid);
    const markPaidButton = button(
      view,
      m.accountingInvoiceMarkPaid({}, { locale })
    );
    expect(markPaidButton).not.toBeNull();
    const expectedRemaining = formatInvoiceTotal(
      { amount: "700.00", currency: "CZK" },
      locale
    );
    expect(
      definition(
        view,
        m.accountingInvoicePartialCreditRemaining({}, { locale })
      )
    ).toBe(expectedRemaining);
    if (markPaidButton) fireEvent.click(markPaidButton);
    expect(view.getByRole("dialog").textContent).toContain(expectedRemaining);

    view.rerender(
      await detailElement({
        ...unpaid,
        paidOn: "2026-09-05",
        paymentStatus: "paid",
        settlement: InvoiceSettlement.Paid({
          paidOn: plainDateStringSchema.make("2026-09-05"),
          variableSymbol: null,
        }),
      })
    );
    expect(
      button(view, m.accountingInvoiceMarkPaid({}, { locale }))
    ).toBeNull();
    expect(
      definition(view, m.accountingInvoiceDetailPaidOn({}, { locale }))
    ).toBeDefined();
    expect(
      definition(
        view,
        m.accountingInvoicePartialCreditRemaining({}, { locale })
      )
    ).toBe(expectedRemaining);
  });

  test("passes the combined remaining balance to the payment dialog for a repeatedly credited invoice and omits it without partial credits", async () => {
    const unpaidPlain = invoiceAdministrationDetail({
      total: "1000.00",
      paymentStatus: "overdue",
      settlement: InvoiceSettlement.PaymentRequested({
        dueDate: plainDateStringSchema.make("2026-09-01"),
        variableSymbol: invoiceVariableSymbolSchema.make("2026000042"),
      }),
    });
    const plainView = await renderDetail(unpaidPlain);
    const plainMarkPaid = button(
      plainView,
      m.accountingInvoiceMarkPaid({}, { locale })
    );
    expect(plainMarkPaid).not.toBeNull();
    if (plainMarkPaid) fireEvent.click(plainMarkPaid);
    expect(plainView.getByRole("dialog").textContent).toContain(
      m.accountingInvoiceMarkPaidDescription({}, { locale })
    );
    expect(plainView.getByRole("dialog").textContent).not.toContain("1,000");
    cleanup();

    const repeatedlyCredited = invoiceAdministrationDetail({
      total: "1000.00",
      creditedAmount: "450.50",
      remainingAmount: "549.50",
      paymentStatus: "due",
      settlement: InvoiceSettlement.PaymentRequested({
        dueDate: plainDateStringSchema.make("2026-09-01"),
        variableSymbol: invoiceVariableSymbolSchema.make("2026000042"),
      }),
      partialCredits: [
        {
          id: correctiveDocumentIdSchema.make(
            "01980000-0000-7000-8000-000000000098"
          ),
          documentNumber: "WS-OD-2026-000001",
          issuedAt: "2026-08-22T10:00:00.000Z",
          creditedAmount: "300.00",
          currency: "CZK",
          cause: "partial_credit",
          source: "admin-ui",
          actor: testEmailAddress("invoice-detail-operator"),
          pdfUrl:
            "/admin/invoices/01980000-0000-7000-8000-000000000042/credit-notes/01980000-0000-7000-8000-000000000098/pdf",
          notices: {
            customer: "accepted",
            internal: "accepted",
            needsAttention: false,
          },
        },
        {
          id: correctiveDocumentIdSchema.make(
            "01980000-0000-7000-8000-000000000099"
          ),
          documentNumber: "WS-OD-2026-000002",
          issuedAt: "2026-08-23T10:00:00.000Z",
          creditedAmount: "150.50",
          currency: "CZK",
          cause: "partial_credit",
          source: "admin-ui",
          actor: testEmailAddress("invoice-detail-operator"),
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
    const repeatedView = await renderDetail(repeatedlyCredited);
    const expectedRemaining = formatInvoiceTotal(
      { amount: "549.50", currency: "CZK" },
      locale
    );
    expect(
      definition(
        repeatedView,
        m.accountingInvoicePartialCreditRemaining({}, { locale })
      )
    ).toBe(expectedRemaining);
    const repeatedMarkPaid = button(
      repeatedView,
      m.accountingInvoiceMarkPaid({}, { locale })
    );
    expect(repeatedMarkPaid).not.toBeNull();
    if (repeatedMarkPaid) fireEvent.click(repeatedMarkPaid);
    expect(repeatedView.getByRole("dialog").textContent).toContain(
      expectedRemaining
    );
  });

  test("shows the payment date of a paid invoice and the legacy actor without one", async () => {
    const view = await renderDetail(
      invoiceAdministrationDetail({
        paidOn: "2026-08-20",
        paymentStatus: "paid",
        settlement: InvoiceSettlement.Paid({
          paidOn: plainDateStringSchema.make("2026-08-20"),
          variableSymbol: null,
        }),
      })
    );

    expect(
      definition(view, m.accountingInvoiceDetailPaidOn({}, { locale }))
    ).toBeDefined();
    expect(
      definition(view, m.accountingInvoiceDetailDueDate({}, { locale }))
    ).toBeUndefined();
    expect(
      definition(view, m.accountingInvoiceDetailActor({}, { locale }))
    ).toBe(m.accountingInvoiceSourceLegacy({}, { locale }));
  });
  const cancellation = (
    notices: InvoiceAdministrationCancellation["notices"]
  ): InvoiceAdministrationCancellation => ({
    cancelledAt: "2026-08-20T10:00:00.000Z",
    cause: "reservation_cancellation",
    source: "dhw-cli",
    actor: testEmailAddress("invoice-detail-operator"),
    correctiveDocumentNumber: "WS-OD-2026-000001",
    correctiveDocumentIssuedAt: "2026-08-20T10:00:00.000Z",
    correctiveDocumentPdfUrl: administrationHref(
      "/[locale]/admin/invoices/[invoiceId]/corrective-document",
      {
        invoiceId: AdministrationInvoiceId.make(
          "01980000-0000-7000-8000-000000000042"
        ),
      }
    ),
    notices,
  });
  const cancelledDetail = (
    notices: InvoiceAdministrationCancellation["notices"]
  ) =>
    invoiceAdministrationDetail({
      cancellation: cancellation(notices),
      cancellationPlan: null,
      needsAttention: notices.needsAttention,
    });
  const button = (
    view: Awaited<ReturnType<typeof renderDetail>>,
    name: string
  ) => view.queryByRole("button", { name });

  test("offers cancelling a live invoice and shows no cancellation panel", async () => {
    const view = await renderDetail(
      invoiceAdministrationDetail({ needsAttention: true })
    );

    expect(
      button(view, m.accountingInvoiceCancelOpen({}, { locale }))
    ).not.toBeNull();
    expect(
      button(view, m.accountingInvoiceRetryDelivery({}, { locale }))
    ).not.toBeNull();
    expect(
      view.queryByRole("heading", {
        name: m.accountingInvoiceCancellationSection({}, { locale }),
      })
    ).toBeNull();
    expect(
      view.queryByText(m.accountingInvoiceCancelledBadge({}, { locale }))
    ).toBeNull();
  });

  test("shows a cancelled invoice's cancellation with its credit note and hide action, without cancel or the original retry", async () => {
    const invoice = cancelledDetail({
      customer: "accepted",
      internal: "accepted",
      needsAttention: false,
    });

    const view = await renderDetail(invoice);

    expect(
      view.getByText(m.accountingInvoiceCancelledBadge({}, { locale }))
    ).toBeDefined();
    expect(
      definition(view, m.accountingInvoiceCancellationActor({}, { locale }))
    ).toBe(invoice.cancellation?.actor);
    expect(
      definition(view, m.accountingInvoiceCancellationChannel({}, { locale }))
    ).toBe(m.accountingInvoiceSourceDhwCli({}, { locale }));
    expect(
      definition(view, m.accountingInvoiceCancellationCause({}, { locale }))
    ).toBe(m.accountingInvoiceCancellationCauseReservation({}, { locale }));
    const creditNote = view.getByRole("link", { name: "WS-OD-2026-000001" });
    expect(creditNote.getAttribute("href")).toBe(
      `/en-US/admin/invoices/${invoice.id}/corrective-document`
    );
    expect(
      button(view, m.accountingInvoiceHideOpen({}, { locale }))
    ).not.toBeNull();
    expect(
      button(view, m.accountingInvoiceCancelOpen({}, { locale }))
    ).toBeNull();
    expect(
      button(view, m.accountingInvoiceRetryDelivery({}, { locale }))
    ).toBeNull();
    expect(
      button(view, m.accountingInvoiceCancellationNoticesRetry({}, { locale }))
    ).toBeNull();
  });

  test("offers resending the cancellation notices while one needs attention", async () => {
    const view = await renderDetail(
      cancelledDetail({
        customer: "failed",
        internal: "accepted",
        needsAttention: true,
      })
    );

    expect(
      button(view, m.accountingInvoiceCancellationNoticesRetry({}, { locale }))
    ).not.toBeNull();
    expect(
      view.getAllByText(m.accountingInvoiceDeliveryStatusFailed({}, { locale }))
        .length
    ).toBeGreaterThan(0);
    expect(
      button(view, m.accountingInvoiceRetryDelivery({}, { locale }))
    ).toBeNull();
  });

  test("links the replaced and replacing invoices the Admin UI still shows", async () => {
    chain = {
      replaces: {
        id: "01980000-0000-7000-8000-000000000041",
        invoiceNumber: "DH-2026-0041",
      },
      replacedBy: null,
    };

    const view = await renderDetail(
      invoiceAdministrationDetail({
        replacesInvoiceId: AdministrationInvoiceId.make(
          "01980000-0000-7000-8000-000000000041"
        ),
        replacedByInvoiceId: AdministrationInvoiceId.make(
          "01980000-0000-7000-8000-000000000043"
        ),
      })
    );

    expect(
      view.getByRole("link", { name: "DH-2026-0041" }).getAttribute("href")
    ).toBe("/en-US/admin/invoices/01980000-0000-7000-8000-000000000041");
    expect(
      definition(view, m.accountingInvoiceDetailReplacedBy({}, { locale }))
    ).toBeUndefined();
  });
});
