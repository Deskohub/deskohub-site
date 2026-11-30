import {
  AccountDataExportLoadFailed,
  AccountDataExportRpcs,
  AccountDataExportUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { listCustomerInvoiceDeliveries } from "../accounting/customer-invoice-deliveries";
import { makeInvoiceReads } from "../accounting/invoice-reads";
import { DiscountApplicationRepository } from "../checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "../checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { MarketingConsentLedger } from "../legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "../reservation/backend/customer-booked-reservations";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { listAccountWithdrawalRecords } from "../withdrawal/backend/account-withdrawal-records";
import {
  AccountDataExportLoadError,
  AccountDataExportRecords,
  AccountDataExportSources,
  AccountDataExportUnavailableError,
  authorizeAccountDataExport,
} from "./backend/account-data-export-records";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import { CustomerDotyposAdapter } from "./backend/customer-dotypos-adapter.service";
import { rpcCurrentCustomerAccount } from "./backend/rpc-current-customer-account";

/** Every section read from the module that owns it in this backend. */
const backendSources = Layer.effect(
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
      marketingConsent: marketingConsents.find,
      legalEvidenceEvents: legalEvidence.listForReservations,
      accessGrants: accessGrants.listForReservations,
      withdrawals: (input) =>
        listAccountWithdrawalRecords(input).pipe(withDatabase),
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
      LegalEvidenceEventRepository.Default,
      ReservationAccessRepository.WithSecureRandom,
      AccountingSnapshotKeyService.Default
    )
  ),
  Layer.provide(ContainerDotypos)
);

/** The RPC caller's account authority, read without any export section. */
const accountDataExportAuthority = Layer.mergeAll(
  rpcCurrentCustomerAccount,
  CustomerAccountLinkRepository.Default
);

/** The RPC caller's own export, re-authorized on every call. */
const accountDataExportRecords = AccountDataExportRecords.Default.pipe(
  Layer.provide(Layer.merge(accountDataExportAuthority, backendSources))
);

/**
 * The export's failures as their typed wire errors. Anything else, such as
 * records that couldn't be built, is a load failure of the account's
 * authority; nothing else crosses.
 */
const answerFailure = (error: { readonly _tag: string }) => {
  if (error instanceof AccountDataExportUnavailableError) {
    return new AccountDataExportUnavailable();
  }
  if (error instanceof AccountDataExportLoadError) {
    return new AccountDataExportLoadFailed({
      code: error.code,
      kind: error.kind,
    });
  }
  return new AccountDataExportLoadFailed({
    code: "account.authority",
    kind: "unreadable",
  });
};

export const AccountDataExportRpcHandlers = AccountDataExportRpcs.toLayer(
  AccountDataExportRpcs.of({
    "AccountDataExport.availability": () =>
      authorizeAccountDataExport.pipe(
        Effect.asVoid,
        Effect.provide(accountDataExportAuthority),
        Effect.mapError(answerFailure)
      ),
    "AccountDataExport.snapshot": () =>
      Effect.flatMap(
        AccountDataExportRecords,
        (records) => records.snapshot
      ).pipe(
        Effect.map(({ generatedAt, sections }) => ({
          generatedAt: generatedAt.toString(),
          sections,
        })),
        Effect.provide(accountDataExportRecords),
        Effect.mapError(answerFailure)
      ),
  })
);
