import {
  type AccountDataExportLoadError,
  AccountDataExportRecords,
  type AccountDataExportSnapshot,
  AccountDataExportSources,
  type AccountDataExportUnavailableError,
  failAccountDataExportLoad,
} from "@deskohub/workspace-backend/features/account/backend/account-data-export-records";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Effect, Layer, type Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { DiscountApplicationRepository } from "@/features/checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@/features/checkout/backend/repositories/payment-attempt.repository";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "@/features/reservation/backend/customer-booked-reservations";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { buildZipArchive } from "@/shared/backend/utils/zip-archive";
import { workspaceSiteConstants } from "@/shared/utils";
import { temporalInstantToPlainDate } from "@/shared/utils/temporal";
import {
  accountDataExportCompletenessNote,
  accountDataExportManifestPath,
  accountDataExportNonAtomicityNote,
  accountDataExportSchemaVersion,
  accountDataExportSections,
} from "../account-data-export-sections";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

export {
  type AccountDataExportAuthority,
  type AccountDataExportFailureCode,
  AccountDataExportLimits,
  AccountDataExportLoadError,
  AccountDataExportUnavailableError,
  authorizeAccountDataExport,
} from "@deskohub/workspace-backend/features/account/backend/account-data-export-records";

/** The archive as a file, ready for `createDownloadResponse`. */
type AccountDataExportFile = {
  readonly bytes: Uint8Array;
  readonly fileName: string;
};

/** The live authority: the browser session's standing and its account link. */
export const accountDataExportAuthorityLive = Layer.mergeAll(
  CurrentCustomerAccount.Live,
  CustomerAccountLinkRepository.Live
);

/** Every section read from the website's own modules and database. */
const localSources = Layer.effect(
  AccountDataExportSources,
  Effect.gen(function* () {
    const dotypos = yield* CustomerDotyposAdapter;
    const workspaceReservations = yield* WorkspaceReservationRepository;
    const bookedReservations = yield* CustomerBookedReservations;
    const payments = yield* PaymentAttemptRepository;
    const latePaymentRecoveries = yield* LatePaymentRecoveryRepository;
    const discountApplications = yield* DiscountApplicationRepository;
    const invoices = yield* InvoiceRepository;
    const invoiceDeliveries = yield* InvoiceEmailDeliveryRepository;
    const marketingConsents = yield* MarketingConsentLedger;
    const legalEvidence = yield* LegalEvidenceEventRepository;
    const accessGrants = yield* ReservationAccessRepository;
    const withdrawals = yield* WithdrawalRepository;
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
      invoiceDeliveries: invoiceDeliveries.listForCustomer,
      marketingConsent: marketingConsents.find,
      legalEvidenceEvents: legalEvidence.listForReservations,
      accessGrants: accessGrants.listForReservations,
      withdrawals: withdrawals.listRecordsForAccount,
    });
  })
);

interface IAccountDataExportService {
  /**
   * The signed-in customer's data archive. Any unreadable source or exceeded
   * limit fails the whole archive.
   */
  readonly download: Effect.Effect<
    AccountDataExportFile,
    AccountDataExportUnavailableError | AccountDataExportLoadError
  >;
}

/**
 * A signed-in customer's self-service data archive, packed from the
 * authorized export `AccountDataExportRecords` reads. The archive lives only
 * in this request's memory; nothing is stored, sent, or logged beyond a
 * fixed failure code.
 */
export class AccountDataExportService extends Context.Service<
  AccountDataExportService,
  IAccountDataExportService
>()("@deskohub-workspace/account/AccountDataExportService") {
  /** The archive packed from the export records the caller provides. */
  static FromRecords = Layer.effect(
    this,
    Effect.map(AccountDataExportRecords, ({ snapshot }) => ({
      download: snapshot.pipe(
        Effect.flatMap(toArchiveFile),
        Effect.withSpan("AccountDataExportService.download")
      ),
    }))
  );

  /** The archive of the records read from the website's own modules. */
  static Default = this.FromRecords.pipe(
    Layer.provide(AccountDataExportRecords.Default),
    Layer.provide(localSources)
  );

  /**
   * The archive of the session the `CustomerAuthentication` the caller
   * provides later reads, such as a customer API request's.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CurrentCustomerAccount.ForProvidedAuthentication,
        CustomerAccountLinkRepository.Live,
        CustomerDotyposAdapter.Live,
        CustomerBookedReservations.Live,
        WorkspaceReservationRepository.Live,
        Layer.mergeAll(
          PaymentAttemptRepository.Default,
          LatePaymentRecoveryRepository.Default,
          DiscountApplicationRepository.Default,
          WithdrawalRepository.Default
        ).pipe(Layer.provide(WorkspaceDatabase.Default)),
        LegalEvidenceEventRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        AccountingStorage.Live,
        InvoiceEmailDeliveryRepository.Live,
        MarketingConsentLedger.Live,
        ReservationAccessRepository.Live
      )
    )
  );

  /** The archive of the browser session's account, as the website serves it. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}

/** An archive entry's JSON text. */
const toJsonFile = (content: object | Schema.Json) =>
  `${JSON.stringify(content, null, 2)}\n`;

/** Packs the export into the archive, the manifest first. */
const toArchiveFile = Effect.fn("AccountDataExportService.toArchiveFile")(
  function* ({ generatedAt, sections }: AccountDataExportSnapshot) {
    const manifest = {
      schemaVersion: accountDataExportSchemaVersion,
      generatedAt,
      sections: accountDataExportSections.map((section) => ({
        path: section.path,
        description: section.manifestDescription,
      })),
      assembledDuringRequest: true,
      nonAtomicityNote: accountDataExportNonAtomicityNote,
      completenessNote: accountDataExportCompletenessNote,
    };
    const bytes = yield* Effect.try({
      try: () =>
        buildZipArchive([
          {
            path: accountDataExportManifestPath,
            content: toJsonFile(manifest),
          },
          ...accountDataExportSections.map(({ path }) => ({
            path,
            content: toJsonFile(sections[path]),
          })),
        ]),
      catch: () => "archive" as const,
    }).pipe(
      Effect.catch(() => failAccountDataExportLoad("archive", "unreadable"))
    );
    const generatedOn = temporalInstantToPlainDate({
      instant: generatedAt,
      timeZone: workspaceSiteConstants.location.timeZone,
    });
    return {
      bytes,
      fileName: `deskohub-account-data-${generatedOn}.zip`,
    } satisfies AccountDataExportFile;
  }
);
