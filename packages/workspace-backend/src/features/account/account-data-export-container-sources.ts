import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { correctiveDocuments } from "../../db/schema";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { sealedCorrectiveDocuments } from "../accounting/corrective-document-reads";
import { listCustomerInvoiceDeliveries } from "../accounting/customer-invoice-deliveries";
import { makeInvoiceReads } from "../accounting/invoice-reads";
import { DiscountApplicationRepository } from "../checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "../checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { AnalyticsConsentLedger } from "../legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "../legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "../reservation/backend/customer-booked-reservations";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { listAccountWithdrawalRecords } from "../withdrawal/backend/account-withdrawal-records";
import { AccountDataExportSources } from "./backend/account-data-export-records";
import { listAccountExportInvoiceDocuments } from "./backend/account-export-invoice-documents";
import { AccountAuthExportRecords } from "./backend/auth/account-auth-export-records";
import { CustomerDotyposAdapter } from "./backend/customer-dotypos-adapter.service";

/**
 * The account data export's sources in the API container: the backend's
 * repositories over the container's database and Dotypos.
 */
/** Every section read from the module that owns it in this backend. */
export const ContainerAccountDataExportSources = Layer.effect(
  AccountDataExportSources,
  Effect.gen(function* () {
    const database = yield* WorkspaceDatabase;
    const dotypos = yield* CustomerDotyposAdapter;
    const workspaceReservations = yield* WorkspaceReservationRepository;
    const bookedReservations = yield* CustomerBookedReservations;
    const payments = yield* PaymentAttemptRepository;
    const latePaymentRecoveries = yield* LatePaymentRecoveryRepository;
    const discountApplications = yield* DiscountApplicationRepository;
    const invoices = yield* makeInvoiceReads;
    const correctives = yield* sealedCorrectiveDocuments;
    const analyticsConsents = yield* AnalyticsConsentLedger;
    const authRecords = yield* AccountAuthExportRecords;
    const marketingConsents = yield* MarketingConsentLedger;
    const legalEvidence = yield* LegalEvidenceEventRepository;
    const accessGrants = yield* ReservationAccessRepository;
    const withDatabase = Effect.provideService(WorkspaceDatabase, database);
    return AccountDataExportSources.of({
      profile: dotypos.readCustomerProfile,
      workspaceReservations: workspaceReservations.listForCustomer,
      bookedReservations: ({ dotyposCustomerId, limit }) =>
        bookedReservations.listForCustomer({
          customerId: dotyposCustomerId,
          limit,
        }),
      payments: payments.listForReservations,
      latePaymentRecoveries: latePaymentRecoveries.listForReservations,
      discountApplications: discountApplications.listForReservations,
      invoices: invoices.listMetadataForCustomer,
      invoiceDeliveries: (input) =>
        listCustomerInvoiceDeliveries(input).pipe(withDatabase),
      invoiceDocuments: listAccountExportInvoiceDocuments({
        listInvoices: invoices.listBoundedForCustomer,
        loadCorrectiveDocument: (invoiceId) =>
          correctives
            .open({
              reference: { type: "invoiceId", id: invoiceId },
              where: eq(correctiveDocuments.cancelledInvoiceId, invoiceId),
            })
            .pipe(Effect.map((opened) => opened?.value ?? null)),
      }),
      marketingConsent: marketingConsents.find,
      legalEvidenceEvents: legalEvidence.listForReservations,
      accessGrants: accessGrants.listForReservations,
      withdrawals: (input) =>
        listAccountWithdrawalRecords(input).pipe(withDatabase),
      passkeys: authRecords.passkeys,
      connectedAssistants: authRecords.connectedAssistants,
      analyticsConsentDecisions: analyticsConsents.listForAccount,
    });
  })
).pipe(
  Layer.provide(
    Layer.mergeAll(
      CustomerDotyposAdapter.Default,
      CustomerBookedReservations.Provider,
      WorkspaceReservationRepository.Default,
      PaymentAttemptRepository.Default,
      LatePaymentRecoveryRepository.Default,
      DiscountApplicationRepository.Default,
      MarketingConsentLedger.Default,
      AnalyticsConsentLedger.Default,
      AccountAuthExportRecords.Default,
      LegalEvidenceEventRepository.Default,
      ReservationAccessRepository.WithSecureRandom,
      AccountingSnapshotKeyService.Default
    )
  ),
  Layer.provide(ContainerDotypos)
);
