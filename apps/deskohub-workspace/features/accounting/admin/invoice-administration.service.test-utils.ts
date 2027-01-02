import type { InvoicePartialCreditRecord } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Layer } from "effect";
import { formatInvoiceNumber } from "@/features/accounting/invoice";
import type { InvoiceCancellationRecord } from "@/features/accounting/invoice-cancellation";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import { InvoiceArchiveRepository } from "../backend/invoice-archive.repository";
import { InvoiceCancellationRepository } from "../backend/invoice-cancellation.repository";
import { InvoiceCancellationService } from "../backend/invoice-cancellation.service";

/** What a live invoice carries for cancellation, archive and replacement. */
export const liveInvoiceStanding = {
  cancellation: null,
  partialCredits: [],
  archivedAt: null,
  replacesInvoiceId: null,
  replacedByInvoiceId: null,
} as const;

/**
 * The cancellation dependencies of `InvoiceAdministrationService` for suites
 * about other operations: every invoice is live and bills no reservation.
 */
export const liveInvoiceCancellationFakes = Layer.mergeAll(
  Layer.mock(InvoiceCancellationService, {
    plan: (id) =>
      Effect.succeed({
        invoice: {
          id,
          invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 1 }),
          issuedOn: plainDateStringSchema.make("2026-01-15"),
          reservationId: null,
          cancelled: false,
          total: "1000.00",
          currency: "CZK",
          creditedAmount: "0.00",
          remainingAmount: "1000.00",
        },
        customerNotice: "not_owed",
        reservation: "none",
        passStaysActive: null,
        partialCreditAllowed: false,
        suggestedCreditAmount: null,
      }),
  }),
  Layer.mock(InvoiceCancellationRepository, {
    find: () => Effect.succeed(null),
    findMany: () =>
      Effect.succeed(new Map<InvoiceId, InvoiceCancellationRecord>()),
    findPartialCreditsForInvoices: () =>
      Effect.succeed(
        new Map<InvoiceId, readonly InvoicePartialCreditRecord[]>()
      ),
  }),
  Layer.mock(InvoiceArchiveRepository, {}),
  Layer.mock(ReservationAdministrationService, {})
);
