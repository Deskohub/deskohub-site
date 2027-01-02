import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  EmailDeliveryIdSchema,
  type EmailMessage,
  type EmailProviderConfig,
  type EmailSendResult,
} from "@deskohub/email";
import { NetworkError } from "@deskohub/email/backend/network-error";
import {
  EmailConfigTag,
  type EmailService,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { resendIdempotencyMismatchCode } from "@deskohub/email-resend";
import { testEmailAddress } from "@deskohub/test-email";
import { correctiveDocumentIdSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { Effect, Layer, Schema } from "effect";
import {
  type AccountingDocumentSnapshot,
  accountingDocumentSnapshotSchema,
} from "@/features/accounting/accounting-document-snapshot";
import {
  correctiveDocumentNumberSchema,
  formatCorrectiveDocumentNumber,
} from "@/features/accounting/corrective-document";
import { isLineItemInvoiceDocument } from "@/features/accounting/invoice";
import {
  makeCoworkInvoiceDocument,
  makeTestManualInvoiceDocument,
} from "@/features/accounting/invoice.test-utils";
import type { InvoiceEmailDeliveryAudience } from "@/features/accounting/invoice-email-delivery";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { workspaceDefaultFromAddress } from "@/shared/backend/config/email.config";
import * as emailRendering from "@/shared/backend/email/render-react-email";
import { requireElement } from "@/shared/testing/route-element.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import {
  type IInvoiceRepository,
  type Invoice,
  InvoiceRepository,
} from "./invoice.repository";
import {
  type IInvoiceCancellationNotices,
  InvoiceCancellationNotices,
} from "./invoice-cancellation-notices";
import {
  type IInvoiceEmailDeliveryRepository,
  InvoiceEmailDeliveryRepository,
} from "./invoice-email-delivery.repository";
import {
  InvoiceEmailDeliveryError,
  InvoiceEmailDeliveryService,
} from "./invoice-email-delivery.service";
import * as invoicePdf from "./invoice-pdf";

const frozenRecipientEmail = testEmailAddress("frozen-recipient");

mock.module("server-only", () => ({}));

// Orchestration tests stub both renders; the immutable-PDF test opts into the
// real PDF render. The spies record executed renders; constructing a lazy
// render Effect does no work.
const renderRealInvoicePdf = invoicePdf.renderInvoicePdf;
const stubInvoicePdf = Buffer.from("stub invoice pdf");
const renderStubInvoicePdf = (
  ..._args: Parameters<typeof invoicePdf.renderInvoicePdf>
): ReturnType<typeof invoicePdf.renderInvoicePdf> =>
  Effect.succeed(stubInvoicePdf);
const renderStubEmail = (
  ..._args: Parameters<typeof emailRendering.renderWorkspaceEmail>
): ReturnType<typeof emailRendering.renderWorkspaceEmail> =>
  Effect.succeed({ html: "stub email", text: "stub email" });
const renderedInvoiceEmails = () =>
  renderWorkspaceEmail.mock.calls.map(([email]) => requireElement(email).props);
const renderInvoicePdf = mock(renderStubInvoicePdf);
const renderWorkspaceEmail = mock(renderStubEmail);
mock.module("./invoice-pdf", () => ({
  ...invoicePdf,
  renderInvoicePdf: (...args: Parameters<typeof invoicePdf.renderInvoicePdf>) =>
    Effect.suspend(() => renderInvoicePdf(...args)),
}));
mock.module("@/shared/backend/email/render-react-email", () => ({
  ...emailRendering,
  renderWorkspaceEmail: (
    ...args: Parameters<typeof emailRendering.renderWorkspaceEmail>
  ) => Effect.suspend(() => renderWorkspaceEmail(...args)),
}));

beforeEach(() => {
  renderInvoicePdf.mockReset();
  renderInvoicePdf.mockImplementation(renderStubInvoicePdf);
  renderWorkspaceEmail.mockReset();
  renderWorkspaceEmail.mockImplementation(renderStubEmail);
});

const document = makeCoworkInvoiceDocument("en-US");
const invoice = {
  id: invoiceIdSchema.make("01980000-0000-7000-8000-00000000000a"),
  workspaceReservationId: document.workspaceReservationId,
  paymentAttemptId: document.paymentAttemptId,
  dotyposCustomerId: document.dotyposCustomerId,
  invoiceNumber: document.invoiceNumber,
  issuedAt: Temporal.Instant.from(document.issuedAt),
  document,
  recordedPayment: null,
  cancellation: null,
  partialCredits: [],
  archivedAt: null,
  replacesInvoiceId: null,
  replacedByInvoiceId: null,
};
const source = makeSourceSnapshot(frozenRecipientEmail);

const emailConfig: EmailProviderConfig = {
  provider: "console",
  defaultFrom: {
    email: workspaceDefaultFromAddress,
    name: "Deskohub Workspace",
  },
};

const sentResult = (id: string): EmailSendResult => ({
  id: EmailDeliveryIdSchema.make(id),
  status: "sent",
  provider: "test",
  timestamp: new Date(),
});

describe("invoice email delivery", () => {
  test("does nothing when no invoice was issued", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ invoice: null, sentMessages });

    const result = await runDelivery(harness);

    expect(result).toEqual({ status: "not_issued" });
    expect(sentMessages).toEqual([]);
    expect(harness.claim).not.toHaveBeenCalled();
  });

  test("never sends, resends or retries the original email of a cancelled invoice", async () => {
    const sentMessages: EmailMessage[] = [];
    const cancelledInvoice: Invoice = {
      ...invoice,
      cancellation: {
        cancelledAt: Temporal.Instant.from("2026-11-15T10:00:00Z"),
        cause: "invoice_cancellation",
        correctiveDocumentNumber: formatCorrectiveDocumentNumber({
          year: 2026,
          sequence: 1,
        }),
      },
    };
    const harness = makeHarness({ invoice: cancelledInvoice, sentMessages });

    const results = [
      await runDelivery(harness),
      await runCustomerResend(harness),
      await runDeliveryByInvoiceId(harness, cancelledInvoice.id),
    ];

    expect(results).toEqual([
      { status: "cancelled" },
      { status: "cancelled" },
      { status: "cancelled" },
    ]);
    expect(sentMessages).toEqual([]);
    expect(harness.claim).not.toHaveBeenCalled();
    expect(harness.claimResend).not.toHaveBeenCalled();
  });

  test("sends the same immutable PDF to the frozen recipient and internal copy", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages });
    renderInvoicePdf.mockImplementation(renderRealInvoicePdf);

    const result = await runDelivery(harness);

    expect(result).toEqual({ status: "delivered", changed: true });
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).toMatchObject({
      to: { email: frozenRecipientEmail },
      subject: `Invoice ${document.invoiceNumber}`,
      tags: ["workspace-invoice-customer"],
      idempotencyKey: `workspace-invoice-customer-${invoice.id}`,
      attachments: [
        {
          filename: `${document.invoiceNumber}.pdf`,
          contentType: "application/pdf",
        },
      ],
    });
    expect(sentMessages[1]).toMatchObject({
      to: { email: testEmailAddress("workspace-internal") },
      subject: `[TESTING] Faktura ${document.invoiceNumber}`,
      tags: ["workspace-invoice-internal"],
      idempotencyKey: `workspace-invoice-internal-${invoice.id}`,
      attachments: [
        {
          filename: `${document.invoiceNumber}.pdf`,
          contentType: "application/pdf",
        },
      ],
    });
    const customerPdf = sentMessages[0]?.attachments?.[0]?.content;
    const internalPdf = sentMessages[1]?.attachments?.[0]?.content;
    assert(Buffer.isBuffer(customerPdf));
    assert(Buffer.isBuffer(internalPdf));
    expect(customerPdf).toEqual(internalPdf);
    expect(customerPdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(harness.markAccepted).toHaveBeenCalledTimes(2);
    expect(harness.markFailed).not.toHaveBeenCalled();
    expect(renderInvoicePdf).toHaveBeenCalledTimes(1);
  });

  test("claims an owed cancellation notice once the customer's email is accepted", async () => {
    const sentMessages: EmailMessage[] = [];
    const acceptedBeforeClaim: string[][] = [];
    const harness = makeHarness({
      sentMessages,
      ensureOwed: () =>
        Effect.sync(() => {
          acceptedBeforeClaim.push(
            harness.markAccepted.mock.calls.map(([input]) => input.audience)
          );
        }),
    });

    await runDelivery(harness);
    await runCustomerResend(harness);

    expect(harness.ensureOwed.mock.calls).toEqual([[invoice.id], [invoice.id]]);
    expect(acceptedBeforeClaim).toEqual([
      ["customer"],
      ["customer", "internal", "customer"],
    ]);
  });

  test("keeps the accepted invoice email when its owed notice cannot be sent", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({
      sentMessages,
      ensureOwed: () =>
        Effect.fail(
          new InvoiceEmailDeliveryError({
            code: "email_delivery_failed",
            paymentAttemptId: invoice.id,
            message: "synthetic notice failure",
          })
        ),
    });

    const result = await runDelivery(harness);

    expect(result).toEqual({ status: "delivered", changed: true });
    expect(sentMessages).toHaveLength(2);
  });

  test("looks for an owed notice only after a customer email is accepted", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({
      sentMessages,
      send: () => Effect.fail(new EmailServiceError("synthetic send failure")),
    });

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "email_delivery_failed",
    });
    expect(harness.ensureOwed).not.toHaveBeenCalled();
  });

  test("renders nothing when every audience was already delivered", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages });
    await runDelivery(harness);
    renderInvoicePdf.mockClear();
    renderWorkspaceEmail.mockClear();

    const repeated = await runDelivery(harness);

    expect(repeated).toEqual({ status: "delivered", changed: false });
    expect(harness.claim).toHaveBeenCalledTimes(4);
    expect(sentMessages).toHaveLength(2);
    expect(renderInvoicePdf).not.toHaveBeenCalled();
    expect(renderWorkspaceEmail).not.toHaveBeenCalled();
  });

  test("releases claimed deliveries when the invoice PDF cannot be rendered", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages });
    renderInvoicePdf.mockImplementationOnce(() =>
      Effect.fail(
        new invoicePdf.InvoicePdfRenderingError({
          message: "synthetic PDF failure",
        })
      )
    );

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "pdf_render_failed",
      paymentAttemptId: document.paymentAttemptId,
    });
    expect(sentMessages).toEqual([]);
    expect(renderInvoicePdf).toHaveBeenCalledTimes(1);
    expect(renderWorkspaceEmail).not.toHaveBeenCalled();
    expect(harness.markFailed).toHaveBeenCalledTimes(2);
    for (const audience of ["customer", "internal"] as const) {
      expect(harness.markFailed).toHaveBeenCalledWith({
        invoiceId: invoice.id,
        audience,
        attemptNumber: 1,
        resend: false,
        failureCode: "pdf_render_failed",
      });
    }
  });

  test("releases a claimed delivery when its email cannot be rendered", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages });
    renderWorkspaceEmail.mockImplementationOnce(() =>
      Effect.fail(new EmailServiceError("synthetic render failure"))
    );

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "email_delivery_failed",
      message: "Invoice delivery email could not be rendered.",
      paymentAttemptId: document.paymentAttemptId,
    });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.tags).toEqual(["workspace-invoice-internal"]);
    expect(harness.markFailed).toHaveBeenCalledTimes(1);
    expect(harness.markFailed).toHaveBeenCalledWith({
      invoiceId: invoice.id,
      audience: "customer",
      attemptNumber: 1,
      resend: false,
      failureCode: "email_send_failed",
    });
  });

  test("retries only the failed audience without replacing the invoice", async () => {
    const sentMessages: EmailMessage[] = [];
    let failInternal = true;
    const harness = makeHarness({
      sentMessages,
      send: (message) => {
        sentMessages.push(message);
        if (
          failInternal &&
          message.tags?.includes("workspace-invoice-internal")
        ) {
          failInternal = false;
          return Effect.fail(new EmailServiceError("synthetic failure"));
        }
        return Effect.succeed(sentResult(`email-${sentMessages.length}`));
      },
    });

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "email_delivery_failed",
      paymentAttemptId: document.paymentAttemptId,
      customerDelivered: true,
    });
    expect(sentMessages).toHaveLength(2);
    expect(harness.markFailed).toHaveBeenCalledWith({
      invoiceId: invoice.id,
      audience: "internal",
      attemptNumber: 1,
      resend: false,
      failureCode: "email_send_failed",
    });

    const retry = await runDelivery(harness);

    expect(retry).toEqual({ status: "delivered", changed: true });
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2]?.tags).toEqual(["workspace-invoice-internal"]);
    expect(sentMessages[2]?.idempotencyKey).toBe(
      sentMessages[1]?.idempotencyKey
    );
    expect(sentMessages[2]?.attachments?.[0]?.filename).toBe(
      `${document.invoiceNumber}.pdf`
    );
  });

  test("tells apart a retry the provider refused because it accepted the email before with other content", async () => {
    const failWith = (code: string) =>
      runDelivery(
        makeHarness({
          sentMessages: [],
          send: () =>
            Effect.fail(
              new NetworkError({
                message: "synthetic unknown outcome",
                code,
                failureKind: "unknown-outcome",
              })
            ),
        })
      );

    await expect(failWith(resendIdempotencyMismatchCode)).rejects.toMatchObject(
      { code: "email_already_accepted" }
    );
    await expect(failWith("timeout")).rejects.toMatchObject({
      code: "email_delivery_failed",
    });
  });

  test("never records a refused repeat as sent", async () => {
    const harness = makeHarness({
      sentMessages: [],
      send: () =>
        Effect.fail(
          new NetworkError({
            message: "synthetic refusal",
            code: resendIdempotencyMismatchCode,
            failureKind: "unknown-outcome",
          })
        ),
    });

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "email_already_accepted",
    });
    expect(harness.markAccepted).not.toHaveBeenCalled();
    expect(harness.markFailed).toHaveBeenCalledTimes(2);
  });

  test("explicitly resends only the customer copy with a new idempotency key", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages });

    await runDelivery(harness);
    const result = await runCustomerResend(harness);

    expect(result).toEqual({ status: "delivered", changed: true });
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2]).toMatchObject({
      to: { email: frozenRecipientEmail },
      tags: ["workspace-invoice-customer"],
      idempotencyKey:
        "workspace-invoice-customer-resend-01980000-0000-7000-8000-00000000000a-2",
    });
    expect(harness.claimResend).toHaveBeenCalledTimes(1);
  });

  test("does not report a resend while another resend owns the claim", async () => {
    const sentMessages: EmailMessage[] = [];
    const harness = makeHarness({ sentMessages, resendClaimed: false });

    await expect(runCustomerResend(harness)).rejects.toMatchObject({
      code: "delivery_in_progress",
    });
    expect(sentMessages).toEqual([]);
    expect(renderInvoicePdf).not.toHaveBeenCalled();
    expect(renderWorkspaceEmail).not.toHaveBeenCalled();
  });

  test("rejects legacy snapshots without a frozen recipient", async () => {
    const sentMessages: EmailMessage[] = [];
    const { delivery: _delivery, ...legacySource } = source;
    const harness = makeHarness({
      sentMessages,
      source: Schema.decodeUnknownSync(accountingDocumentSnapshotSchema)(
        legacySource
      ),
    });

    await expect(runDelivery(harness)).rejects.toMatchObject({
      code: "delivery_recipient_unavailable",
    });
    expect(sentMessages).toEqual([]);
    expect(harness.claim).not.toHaveBeenCalled();
  });

  test("delivers a manual invoice to its immutable document recipient", async () => {
    const sentMessages: EmailMessage[] = [];
    const manualDocument = makeTestManualInvoiceDocument("en-US");
    const manualInvoice: Invoice = {
      id: manualDocument.invoiceId,
      workspaceReservationId: null,
      paymentAttemptId: null,
      dotyposCustomerId: manualDocument.dotyposCustomerId,
      invoiceNumber: manualDocument.invoiceNumber,
      issuedAt: Temporal.Instant.from(manualDocument.issuedAt),
      document: manualDocument,
      recordedPayment: null,
      cancellation: null,
      archivedAt: null,
      replacesInvoiceId: null,
      replacedByInvoiceId: null,
    };
    const harness = makeHarness({ invoice: manualInvoice, sentMessages });

    const result = await runDeliveryByInvoiceId(harness, manualInvoice.id);

    expect(result).toEqual({ status: "delivered", changed: true });
    expect(sentMessages[0]?.to).toEqual({
      email: testEmailAddress("manual-invoice"),
    });
    expect(sentMessages[0]?.idempotencyKey).toBe(
      `${sentMessages[0]?.tags?.[0]}-${manualInvoice.id}`
    );
    expect(renderedInvoiceEmails()).toEqual([
      {
        invoiceNumber: manualInvoice.invoiceNumber,
        invoice: {
          source: "manual",
          requestsPayment: true,
          paymentDetails: {
            amountDue: "CZK\u00a0450",
            dueDate: "Sep 1, 2026",
            variableSymbol: "2026000042",
          },
        },
        recipient: { audience: "customer", locale: "en-US" },
      },
      {
        invoiceNumber: manualInvoice.invoiceNumber,
        invoice: { source: "manual", requestsPayment: true },
        recipient: { audience: "internal" },
      },
    ]);
    expect(harness.accountingSnapshots.find).not.toHaveBeenCalled();
  });

  test("does not request payment in the email for a paid manual invoice", async () => {
    const sentMessages: EmailMessage[] = [];
    const manualDocument = makeTestManualInvoiceDocument("en-US", "450", {
      status: "paid",
      date: "2026-08-20",
    });
    const manualInvoice: Invoice = {
      id: manualDocument.invoiceId,
      workspaceReservationId: null,
      paymentAttemptId: null,
      dotyposCustomerId: manualDocument.dotyposCustomerId,
      invoiceNumber: manualDocument.invoiceNumber,
      issuedAt: Temporal.Instant.from(manualDocument.issuedAt),
      document: manualDocument,
      recordedPayment: null,
      cancellation: null,
      archivedAt: null,
      replacesInvoiceId: null,
      replacedByInvoiceId: null,
    };

    await runDeliveryByInvoiceId(
      makeHarness({ invoice: manualInvoice, sentMessages }),
      manualInvoice.id
    );

    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: false },
      recipient: { audience: "customer", locale: "en-US" },
    });
  });

  test("does not request payment in the email for a non-positive manual invoice", async () => {
    const sentMessages: EmailMessage[] = [];
    const manualDocument = makeTestManualInvoiceDocument("en-US", "0");
    const manualInvoice: Invoice = {
      id: manualDocument.invoiceId,
      workspaceReservationId: null,
      paymentAttemptId: null,
      dotyposCustomerId: manualDocument.dotyposCustomerId,
      invoiceNumber: manualDocument.invoiceNumber,
      issuedAt: Temporal.Instant.from(manualDocument.issuedAt),
      document: manualDocument,
      recordedPayment: null,
      cancellation: null,
      archivedAt: null,
      replacesInvoiceId: null,
      replacedByInvoiceId: null,
    };

    await runDeliveryByInvoiceId(
      makeHarness({ invoice: manualInvoice, sentMessages }),
      manualInvoice.id
    );

    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: false },
      recipient: { audience: "customer", locale: "en-US" },
    });
  });

  test("does not request payment when resending a manual invoice marked paid by staff", async () => {
    const sentMessages: EmailMessage[] = [];
    const manualDocument = makeTestManualInvoiceDocument("en-US", "450");
    const manualInvoice: Invoice = {
      id: manualDocument.invoiceId,
      workspaceReservationId: null,
      paymentAttemptId: null,
      dotyposCustomerId: manualDocument.dotyposCustomerId,
      invoiceNumber: manualDocument.invoiceNumber,
      issuedAt: Temporal.Instant.from(manualDocument.issuedAt),
      document: manualDocument,
      recordedPayment: { paidOn: plainDateStringSchema.make("2026-08-22") },
      cancellation: null,
      partialCredits: [],
      archivedAt: null,
      replacesInvoiceId: null,
      replacedByInvoiceId: null,
    };

    await runDeliveryByInvoiceId(
      makeHarness({ invoice: manualInvoice, sentMessages }),
      manualInvoice.id
    );

    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: false },
      recipient: { audience: "customer", locale: "en-US" },
    });
  });

  test("includes credited and remaining amounts when resending a partially credited manual invoice", async () => {
    const creditNote = {
      id: correctiveDocumentIdSchema.make(
        "01980000-0000-7000-8000-0000000000bb"
      ),
      documentNumber: correctiveDocumentNumberSchema.make("WS-OD-2026-000021"),
      issuedAt: Temporal.Instant.from("2026-08-21T10:00:00Z"),
      creditedAmount: "150.00",
      currency: "CZK",
      cause: "partial_credit" as const,
    };
    const unpaidDoc = makeTestManualInvoiceDocument("en-US", "450.00");
    const unpaidInvoice: Invoice = {
      id: unpaidDoc.invoiceId,
      workspaceReservationId: null,
      paymentAttemptId: null,
      dotyposCustomerId: unpaidDoc.dotyposCustomerId,
      invoiceNumber: unpaidDoc.invoiceNumber,
      issuedAt: Temporal.Instant.from(unpaidDoc.issuedAt),
      document: unpaidDoc,
      recordedPayment: null,
      cancellation: null,
      partialCredits: [creditNote],
      archivedAt: null,
      replacesInvoiceId: null,
      replacedByInvoiceId: null,
    };

    await runDeliveryByInvoiceId(
      makeHarness({ invoice: unpaidInvoice, sentMessages: [] }),
      unpaidInvoice.id
    );
    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: true },
      creditSummary: {
        creditNoteNumbers: ["WS-OD-2026-000021"],
        paid: false,
      },
      recipient: { audience: "customer", locale: "en-US" },
    });
    expect(renderedInvoiceEmails()[0]?.creditSummary?.creditedAmount).toContain(
      "150"
    );
    expect(
      renderedInvoiceEmails()[0]?.creditSummary?.remainingAmount
    ).toContain("300");
    expect(renderInvoicePdf).toHaveBeenCalledWith(unpaidDoc, null, [
      creditNote,
    ]);

    renderWorkspaceEmail.mockClear();
    renderInvoicePdf.mockClear();

    const paidInvoice: Invoice = {
      ...unpaidInvoice,
      recordedPayment: { paidOn: plainDateStringSchema.make("2026-08-22") },
    };
    await runDeliveryByInvoiceId(
      makeHarness({ invoice: paidInvoice, sentMessages: [] }),
      paidInvoice.id
    );
    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: false },
      creditSummary: {
        creditNoteNumbers: ["WS-OD-2026-000021"],
        paid: true,
      },
    });
    expect(
      renderedInvoiceEmails()[0]?.creditSummary?.remainingAmount
    ).toContain("300");

    renderWorkspaceEmail.mockClear();
    const fullyCoveredInvoice: Invoice = {
      ...unpaidInvoice,
      partialCredits: [{ ...creditNote, creditedAmount: "450.00" }],
    };
    await runDeliveryByInvoiceId(
      makeHarness({ invoice: fullyCoveredInvoice, sentMessages: [] }),
      fullyCoveredInvoice.id
    );
    expect(renderedInvoiceEmails()[0]).toMatchObject({
      invoice: { source: "manual", requestsPayment: false },
      creditSummary: {
        creditNoteNumbers: ["WS-OD-2026-000021"],
        paid: false,
      },
    });
  });
});

const harnessLayer = (harness: ReturnType<typeof makeHarness>) =>
  InvoiceEmailDeliveryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(InvoiceRepository, harness.invoices),
        Layer.succeed(AccountingDocumentSnapshots, harness.accountingSnapshots),
        Layer.succeed(InvoiceEmailDeliveryRepository, harness.deliveries),
        Layer.succeed(InvoiceCancellationNotices, harness.notices),
        Layer.succeed(EmailServiceTag, harness.emailService),
        Layer.succeed(EmailConfigTag, emailConfig)
      )
    )
  );

const runDelivery = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* InvoiceEmailDeliveryService;
    return yield* service.deliverByPaymentAttemptId({
      paymentAttemptId: document.paymentAttemptId,
    });
  }).pipe(Effect.provide(harnessLayer(harness)), Effect.runPromise);

const runCustomerResend = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* InvoiceEmailDeliveryService;
    return yield* service.resendCustomerByPaymentAttemptId({
      paymentAttemptId: document.paymentAttemptId,
    });
  }).pipe(Effect.provide(harnessLayer(harness)), Effect.runPromise);

const runDeliveryByInvoiceId = (
  harness: ReturnType<typeof makeHarness>,
  invoiceId: string
) =>
  Effect.gen(function* () {
    const service = yield* InvoiceEmailDeliveryService;
    return yield* service.deliverByInvoiceId({ invoiceId });
  }).pipe(Effect.provide(harnessLayer(harness)), Effect.runPromise);

const makeHarness = (options: {
  readonly sentMessages: EmailMessage[];
  readonly invoice?: Invoice | null;
  readonly source?: AccountingDocumentSnapshot;
  readonly send?: EmailService["send"];
  readonly resendClaimed?: boolean;
  readonly ensureOwed?: IInvoiceCancellationNotices["ensureOwed"];
}) => {
  const states = new Map<InvoiceEmailDeliveryAudience, "accepted" | "failed">();
  const attempts = new Map<InvoiceEmailDeliveryAudience, number>();
  const claim = mock(
    ({ audience }: Parameters<IInvoiceEmailDeliveryRepository["claim"]>[0]) => {
      if (states.get(audience) === "accepted") return Effect.succeed(null);
      const attemptNumber = (attempts.get(audience) ?? 0) + 1;
      attempts.set(audience, attemptNumber);
      return Effect.succeed({ attemptNumber, resend: false });
    }
  );
  const markAccepted = mock(
    (input: Parameters<IInvoiceEmailDeliveryRepository["markAccepted"]>[0]) => {
      states.set(input.audience, "accepted");
      return Effect.void;
    }
  );
  const claimResend = mock(() => {
    if (options.resendClaimed === false) return Effect.succeed(null);
    const attemptNumber = (attempts.get("customer") ?? 0) + 1;
    attempts.set("customer", attemptNumber);
    return Effect.succeed({ attemptNumber, resend: true });
  });
  const markFailed = mock(
    (input: Parameters<IInvoiceEmailDeliveryRepository["markFailed"]>[0]) => {
      states.set(input.audience, "failed");
      return Effect.void;
    }
  );
  const deliveries: IInvoiceEmailDeliveryRepository = {
    claim,
    claimResend,
    markAccepted,
    markFailed,
    status: () => Effect.die("status is not part of delivery"),
    listForCustomer: () =>
      Effect.die("customer delivery listing is not part of delivery"),
  };
  const selectedInvoice =
    options.invoice === undefined ? invoice : options.invoice;
  const invoices: Partial<IInvoiceRepository> = {
    findById: mock(() => Effect.succeed(selectedInvoice)),
    findLatestByPaymentAttemptId: mock(() =>
      Effect.succeed(
        selectedInvoice &&
          !isLineItemInvoiceDocument(selectedInvoice.document) &&
          selectedInvoice.workspaceReservationId !== null &&
          selectedInvoice.paymentAttemptId !== null
          ? {
              ...selectedInvoice,
              workspaceReservationId: selectedInvoice.workspaceReservationId,
              paymentAttemptId: selectedInvoice.paymentAttemptId,
              document: selectedInvoice.document,
            }
          : null
      )
    ),
    getSuggestedVariableSymbol: mock(() => Effect.succeed("2026000001")),
    issue: mock(() => Effect.die("issuance is not used by delivery")),
    issueManual: mock(() => Effect.die("issuance is not used by delivery")),
    list: mock(() => Effect.succeed([])),
  };
  const accountingSnapshots = {
    find: mock(() => Effect.succeed(options.source ?? source)),
  };
  const emailService: EmailService = {
    send:
      options.send ??
      mock((message: EmailMessage) => {
        options.sentMessages.push(message);
        return Effect.succeed(
          sentResult(`email-${options.sentMessages.length}`)
        );
      }),
    sendBatch: () => Effect.die("Invoice delivery tests do not send batches."),
  };

  const ensureOwed = mock(options.ensureOwed ?? (() => Effect.void));
  const notices: IInvoiceCancellationNotices = {
    deliver: () =>
      Effect.die("notice delivery is not part of invoice delivery"),
    ensureOwed,
  };

  return {
    accountingSnapshots,
    claim,
    claimResend,
    deliveries,
    emailService,
    ensureOwed,
    invoices,
    markAccepted,
    markFailed,
    notices,
  };
};

function makeSourceSnapshot(email: string): AccountingDocumentSnapshot {
  const {
    paymentAttemptId: _paymentAttemptId,
    invoiceNumber: _invoiceNumber,
    issuedAt: _issuedAt,
    fulfilledAt: _fulfilledAt,
    paidAt: _paidAt,
    supplier: invoiceSupplier,
    ...identity
  } = document;
  const { commercialRegister: _commercialRegister, ...supplier } =
    invoiceSupplier;

  return Schema.decodeUnknownSync(accountingDocumentSnapshotSchema)({
    ...identity,
    supplier,
    delivery: { email },
  });
}
