import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { censorLogValue } from "@deskohub/workspace-telemetry/censorship";
import { Effect, Layer } from "effect";
import { ReportedWorkspaceEmail } from "../../../shared/backend/config/reported-email.config";
import { internalWorkspaceEmailRecipientFor } from "../../../shared/backend/email/workspace-email-recipients";
import { AccountingDocumentSnapshots } from "../accounting-document-snapshots";
import { AccountingStorage } from "../accounting-storage";
import { InvoiceRepository } from "../invoice.repository";
import {
  InvoiceCancellationRepository,
  type InvoiceNoticeClaim,
} from "../invoice-cancellation.repository";
import {
  type IInvoiceCancellationNotices,
  InvoiceCancellationNotices,
} from "../invoice-cancellation-notices";
import { renderCorrectiveDocumentPdfFile } from "./corrective-document-pdf";
import { renderInvoiceCancellationNoticeEmail } from "./invoice-cancellation-notice-email";
import {
  type ClaimedInvoiceEmail,
  deliveryError,
  type InvoiceEmailDeliveryError,
  makeClaimedInvoiceEmailSender,
  resolveInvoiceEmailRecipient,
  settleDelivery,
} from "./invoice-email-sending";

/**
 * Cancellation and partial-credit notice delivery over the notice ledgers:
 * each claimed notice goes through the email service with the corrective
 * document attached.
 */
export const invoiceCancellationNoticesLayer = Layer.effect(
  InvoiceCancellationNotices,
  Effect.gen(function* () {
    const cancellations = yield* InvoiceCancellationRepository;
    const invoices = yield* InvoiceRepository;
    const accountingSnapshots = yield* AccountingDocumentSnapshots;
    const send = yield* makeClaimedInvoiceEmailSender;

    const loadInvoiceAndRecipient = Effect.fnUntraced(function* (
      invoiceId: InvoiceId
    ) {
      const invoice = yield* invoices.findById(invoiceId).pipe(
        Effect.mapError((cause) =>
          deliveryError({
            code: "invoice_load_failed",
            paymentAttemptId: invoiceId,
            message: "Corrected invoice could not be loaded for its notice.",
            cause,
          })
        )
      );
      if (!invoice) {
        return yield* deliveryError({
          code: "invoice_load_failed",
          paymentAttemptId: invoiceId,
          message: "Corrected invoice was not found for its notice.",
        });
      }
      const recipient = yield* resolveInvoiceEmailRecipient(invoice).pipe(
        Effect.provideService(AccountingDocumentSnapshots, accountingSnapshots)
      );
      return { invoice, recipient };
    });

    const loadNotice = Effect.fn("InvoiceCancellationNotices.loadNotice")(
      function* (invoiceId: InvoiceId) {
        const { invoice, recipient } =
          yield* loadInvoiceAndRecipient(invoiceId);
        const correctiveDocument = yield* cancellations
          .loadCorrectiveDocument(invoiceId)
          .pipe(
            Effect.mapError((cause) =>
              deliveryError({
                code: "invoice_load_failed",
                paymentAttemptId: invoiceId,
                message:
                  "Corrective document could not be loaded for delivery.",
                cause,
              })
            )
          );
        if (!correctiveDocument) {
          return yield* deliveryError({
            code: "invoice_load_failed",
            paymentAttemptId: invoiceId,
            message: "Only a cancelled invoice has a cancellation notice.",
          });
        }

        return {
          invoice,
          correctiveDocument,
          recipient,
          renderPdf: yield* Effect.cached(
            renderCorrectiveDocumentPdfFile(correctiveDocument).pipe(
              Effect.map((file) => file.bytes)
            )
          ),
        };
      }
    );

    const loadPartialCreditNotice = Effect.fn(
      "InvoiceCancellationNotices.loadPartialCreditNotice"
    )(function* (invoiceId: InvoiceId, partialCreditId: CorrectiveDocumentId) {
      const { invoice, recipient } = yield* loadInvoiceAndRecipient(invoiceId);
      const correctiveDocument = yield* cancellations
        .loadPartialCreditDocument(partialCreditId)
        .pipe(
          Effect.mapError((cause) =>
            deliveryError({
              code: "invoice_load_failed",
              paymentAttemptId: invoiceId,
              message: "Partial credit note could not be loaded for delivery.",
              cause,
            })
          )
        );
      if (!correctiveDocument) {
        return yield* deliveryError({
          code: "invoice_load_failed",
          paymentAttemptId: invoiceId,
          message: "Partial credit note was not found for delivery.",
        });
      }

      return {
        invoice,
        correctiveDocument,
        recipient,
        renderPdf: yield* Effect.cached(
          renderCorrectiveDocumentPdfFile(correctiveDocument).pipe(
            Effect.map((file) => file.bytes)
          )
        ),
      };
    });

    /** A notice that never reached sending is released for the next attempt. */
    const releaseClaims = (input: {
      readonly invoiceId: InvoiceId;
      readonly claims: readonly InvoiceNoticeClaim[];
      readonly error: InvoiceEmailDeliveryError;
      readonly markFailed: (
        claim: InvoiceNoticeClaim
      ) => Effect.Effect<void, unknown>;
    }) =>
      Effect.forEach(
        input.claims,
        (claim) =>
          input.markFailed(claim).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Failed corrective notice was not recorded", {
                cause: censorLogValue(cause),
                invoiceId: input.invoiceId,
                audience: claim.audience,
                code: input.error.code,
              })
            )
          ),
        { discard: true }
      );

    const loadSummary = (invoiceId: InvoiceId) =>
      cancellations.find(invoiceId).pipe(
        Effect.mapError((cause) =>
          deliveryError({
            code: "persistence_failed",
            paymentAttemptId: invoiceId,
            message: "Cancellation notice ledger could not be read.",
            cause,
          })
        ),
        Effect.flatMap((record) =>
          record
            ? Effect.succeed(record.notices)
            : deliveryError({
                code: "invoice_load_failed",
                paymentAttemptId: invoiceId,
                message: "Only a cancelled invoice has a cancellation notice.",
              })
        )
      );

    const loadPartialCreditSummary = (
      invoiceId: InvoiceId,
      partialCreditId: CorrectiveDocumentId
    ) =>
      cancellations.findPartialCredit(partialCreditId).pipe(
        Effect.mapError((cause) =>
          deliveryError({
            code: "persistence_failed",
            paymentAttemptId: invoiceId,
            message: "Partial credit notice ledger could not be read.",
            cause,
          })
        ),
        Effect.flatMap((record) =>
          record
            ? Effect.succeed(record.notices)
            : deliveryError({
                code: "invoice_load_failed",
                paymentAttemptId: invoiceId,
                message: "Partial credit note was not found.",
              })
        )
      );

    const sendClaimedNotices = Effect.fnUntraced(function* (input: {
      readonly notice: {
        readonly invoice: Parameters<
          typeof renderInvoiceCancellationNoticeEmail
        >[0]["invoice"];
        readonly correctiveDocument: Parameters<
          typeof renderInvoiceCancellationNoticeEmail
        >[0]["correctiveDocument"];
        readonly recipient: string;
        readonly renderPdf: ClaimedInvoiceEmail["attachment"]["render"];
      };
      readonly claims: readonly InvoiceNoticeClaim[];
      readonly idempotencyKeyFor: (
        audience: InvoiceNoticeClaim["audience"]
      ) => string;
      readonly ledgerFor: (
        claim: InvoiceNoticeClaim
      ) => ClaimedInvoiceEmail["ledger"];
    }) {
      const results = yield* Effect.forEach(
        [...input.claims].sort(
          (left, right) =>
            audienceOrder[left.audience] - audienceOrder[right.audience]
        ),
        (claim) =>
          send({
            invoice: input.notice.invoice,
            audience: claim.audience,
            recipient:
              claim.audience === "customer"
                ? { email: input.notice.recipient }
                : internalWorkspaceEmailRecipientFor(input.notice.recipient),
            attachment: {
              fileName: `${input.notice.correctiveDocument.documentNumber}.pdf`,
              render: input.notice.renderPdf,
            },
            renderEmail: renderInvoiceCancellationNoticeEmail({
              invoice: input.notice.invoice,
              correctiveDocument: input.notice.correctiveDocument,
              audience: claim.audience,
            }),
            category: invoiceCancellationNoticeEmailCategory,
            source: "workspace-invoice-cancellation-notice",
            idempotencyKey: input.idempotencyKeyFor(claim.audience),
            ledger: input.ledgerFor(claim),
          }).pipe(
            settleDelivery,
            Effect.map((result) => ({ audience: claim.audience, result }))
          )
      );

      const failed = results.find(({ result }) => !result.success);
      if (failed && !failed.result.success) {
        const customerDelivered = results.some(
          ({ audience, result }) => audience === "customer" && result.success
        );
        const { error } = failed.result;
        return yield* failed.audience === "internal" && customerDelivered
          ? deliveryError({
              code: error.code,
              paymentAttemptId: error.paymentAttemptId,
              message: error.message,
              customerDelivered,
              cause: error,
            })
          : error;
      }
    });

    const deliver: IInvoiceCancellationNotices["deliver"] = Effect.fn(
      "InvoiceCancellationNotices.deliver"
    )(function* ({
      invoiceId,
      claims,
    }: {
      readonly invoiceId: InvoiceId;
      readonly claims: readonly InvoiceNoticeClaim[];
    }) {
      if (claims.length === 0) {
        return { changed: false, notices: yield* loadSummary(invoiceId) };
      }

      const notice = yield* loadNotice(invoiceId).pipe(
        Effect.tapError((error) =>
          releaseClaims({
            invoiceId,
            claims,
            error,
            markFailed: (claim) =>
              cancellations.markNoticeFailed({
                invoiceId,
                audience: claim.audience,
                attemptNumber: claim.attemptNumber,
                failureCode: "email_send_failed",
              }),
          })
        )
      );
      yield* sendClaimedNotices({
        notice,
        claims,
        idempotencyKeyFor: (audience) =>
          `workspace-invoice-cancellation-${audience}-${invoiceId}`,
        ledgerFor: (claim) => ({
          markAccepted: (accepted) =>
            cancellations.markNoticeAccepted({
              invoiceId,
              audience: claim.audience,
              attemptNumber: claim.attemptNumber,
              ...accepted,
            }),
          markFailed: (failureCode) =>
            cancellations.markNoticeFailed({
              invoiceId,
              audience: claim.audience,
              attemptNumber: claim.attemptNumber,
              failureCode,
            }),
        }),
      });
      return { changed: true, notices: yield* loadSummary(invoiceId) };
    });

    const deliverPartialCredit: NonNullable<
      IInvoiceCancellationNotices["deliverPartialCredit"]
    > = Effect.fn("InvoiceCancellationNotices.deliverPartialCredit")(
      function* ({ invoiceId, partialCreditId, claims }) {
        if (claims.length === 0) {
          return {
            changed: false,
            notices: yield* loadPartialCreditSummary(
              invoiceId,
              partialCreditId
            ),
          };
        }

        const notice = yield* loadPartialCreditNotice(
          invoiceId,
          partialCreditId
        ).pipe(
          Effect.tapError((error) =>
            releaseClaims({
              invoiceId,
              claims,
              error,
              markFailed: (claim) =>
                cancellations.markPartialCreditNoticeFailed({
                  partialCreditId,
                  audience: claim.audience,
                  attemptNumber: claim.attemptNumber,
                  failureCode: "email_send_failed",
                }),
            })
          )
        );
        yield* sendClaimedNotices({
          notice,
          claims,
          idempotencyKeyFor: (audience) =>
            `workspace-invoice-partial-credit-${audience}-${partialCreditId}`,
          ledgerFor: (claim) => ({
            markAccepted: (accepted) =>
              cancellations.markPartialCreditNoticeAccepted({
                partialCreditId,
                audience: claim.audience,
                attemptNumber: claim.attemptNumber,
                ...accepted,
              }),
            markFailed: (failureCode) =>
              cancellations.markPartialCreditNoticeFailed({
                partialCreditId,
                audience: claim.audience,
                attemptNumber: claim.attemptNumber,
                failureCode,
              }),
          }),
        });
        return {
          changed: true,
          notices: yield* loadPartialCreditSummary(invoiceId, partialCreditId),
        };
      }
    );

    const ensureOwed: IInvoiceCancellationNotices["ensureOwed"] = Effect.fn(
      "InvoiceCancellationNotices.ensureOwed"
    )(function* (invoiceId: InvoiceId) {
      let firstError: InvoiceEmailDeliveryError | null = null;

      // Full cancellation notice owed when the invoice email landed in flight.
      const claim = yield* cancellations
        .claimNotice({ invoiceId, audience: "customer" })
        .pipe(
          Effect.mapError((cause) =>
            deliveryError({
              code: "persistence_failed",
              paymentAttemptId: invoiceId,
              message: "Owed cancellation notice could not be claimed.",
              cause,
            })
          )
        );
      if (claim) {
        yield* deliver({ invoiceId, claims: [claim] }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              firstError ??= error;
            })
          )
        );
      }

      // Partial credit notes owed when the invoice email landed in flight.
      const partialCreditIds = yield* cancellations
        .listPartialCreditIdsForInvoice(invoiceId)
        .pipe(
          Effect.mapError((cause) =>
            deliveryError({
              code: "persistence_failed",
              paymentAttemptId: invoiceId,
              message: "Partial credit notes could not be listed.",
              cause,
            })
          )
        );
      for (const partialCreditId of partialCreditIds) {
        const partialClaim = yield* cancellations
          .claimPartialCreditNotice({ partialCreditId, audience: "customer" })
          .pipe(
            Effect.mapError((cause) =>
              deliveryError({
                code: "persistence_failed",
                paymentAttemptId: invoiceId,
                message: "Owed partial credit notice could not be claimed.",
                cause,
              })
            )
          );
        if (partialClaim) {
          yield* deliverPartialCredit({
            invoiceId,
            partialCreditId,
            claims: [partialClaim],
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                firstError ??= error;
              })
            )
          );
        }
      }

      if (firstError) return yield* Effect.fail(firstError);
    });

    return {
      deliver,
      deliverPartialCredit,
      ensureOwed,
    } satisfies IInvoiceCancellationNotices;
  })
);

const invoiceCancellationNoticeEmailCategory =
  "workspace-invoice-cancellation-notice";

/** Customers hear first, so a staff-copy failure never delays their notice. */
const audienceOrder = { customer: 0, internal: 1 } as const;

/** The notices over the caller's database, with live storage and email. */
export const invoiceCancellationNoticesLiveOverDatabase =
  invoiceCancellationNoticesLayer.pipe(
    Layer.provide(
      Layer.merge(
        AccountingStorage.LiveOverDatabase,
        ReportedWorkspaceEmail.LiveOverDatabase
      )
    )
  );
