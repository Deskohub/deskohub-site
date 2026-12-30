import {
  accountDataExportCompletenessNote,
  accountDataExportDocumentKinds,
  accountDataExportManifestPath,
  accountDataExportNonAtomicityNote,
  accountDataExportSchemaVersion,
  accountDataExportSections,
} from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { temporalInstantToPlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, type Schema } from "effect";
import { buildZipArchive } from "../../../shared/backend/utils/zip-archive";
import { InvoiceRepository } from "../../accounting/invoice.repository";
import { InvoiceCancellationRepository } from "../../accounting/invoice-cancellation.repository";
import { InvoiceEmailDeliveryRepository } from "../../accounting/invoice-email-delivery.repository";
import { DiscountApplicationRepository } from "../../checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "../../checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../../checkout/backend/repositories/payment-attempt.repository";
import { AnalyticsConsentLedger } from "../../legal/backend/analytics-consent-ledger";
import { PublishedMarketingConsentLedger } from "../../legal/backend/published-marketing-consent-ledger";
import { CustomerBookedReservations } from "../../reservation/backend/customer-booked-reservations";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../../reservation-access/backend/reservation-access.repository";
import { WithdrawalRepository } from "../../withdrawal/backend/withdrawal.repository";
import {
  type AccountDataExportLoadError,
  AccountDataExportRecords,
  type AccountDataExportSnapshot,
  AccountDataExportSources,
  type AccountDataExportUnavailableError,
  failAccountDataExportLoad,
} from "./account-data-export-records";
import { listAccountExportInvoiceDocuments } from "./account-export-invoice-documents";
import { AccountAuthExportRecords } from "./auth/account-auth-export-records";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

/** The archive as a file, ready for `createDownloadResponse`. */
type AccountDataExportFile = {
  readonly bytes: Uint8Array;
  readonly fileName: string;
};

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
    const marketingConsents = yield* PublishedMarketingConsentLedger;
    const legalEvidence = yield* LegalEvidenceEventRepository;
    const accessGrants = yield* ReservationAccessRepository;
    const withdrawals = yield* WithdrawalRepository;
    const cancellations = yield* InvoiceCancellationRepository;
    const analyticsConsents = yield* AnalyticsConsentLedger;
    const authRecords = yield* AccountAuthExportRecords;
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
      invoiceDocuments: listAccountExportInvoiceDocuments({
        listInvoices: invoices.listBoundedForCustomer,
        loadCorrectiveDocument: cancellations.loadCorrectiveDocument,
        loadPartialCreditDocument: cancellations.loadPartialCreditDocument,
      }),
      marketingConsent: marketingConsents.find,
      replacedMarketingConsents: ({ dotyposCustomerId, limit }) =>
        marketingConsents.listReplaced({
          customerId: dotyposCustomerId,
          limit,
        }),
      legalEvidenceEvents: legalEvidence.listForReservations,
      accessGrants: accessGrants.listForReservations,
      issuedPins: accessGrants.listIssuedPinsForReservations,
      withdrawals: withdrawals.listRecordsForAccount,
      passkeys: authRecords.passkeys,
      connectedAssistants: authRecords.connectedAssistants,
      analyticsConsentDecisions: analyticsConsents.listForAccount,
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

  /** The archive of the records read from the website's own modules; the
   * caller provides each source's repository. */
  static Default = this.FromRecords.pipe(
    Layer.provide(AccountDataExportRecords.Default),
    Layer.provide(localSources)
  );
}

/** An archive entry's JSON text. */
const toJsonFile = (content: object | Schema.Json) =>
  `${JSON.stringify(content, null, 2)}\n`;

/**
 * The manifest's description of a PDF document entry: a `.pdf` file directly
 * in one document kind's directory. Undefined for any other path.
 */
const documentDescription = (path: string) =>
  accountDataExportDocumentKinds.find(({ directory }) => {
    const name = path.slice(directory.length);
    return (
      path.startsWith(directory) &&
      name.endsWith(".pdf") &&
      name.length > ".pdf".length &&
      !name.includes("/")
    );
  })?.manifestDescription;

/**
 * Packs the export into the archive, the manifest first, then the sections
 * and the PDF documents. A document outside every document directory fails
 * the archive rather than going undescribed.
 */
const toArchiveFile = Effect.fn("AccountDataExportService.toArchiveFile")(
  function* ({ generatedAt, sections, documents }: AccountDataExportSnapshot) {
    const describedDocuments = documents.map(({ path }) => ({
      path,
      description: documentDescription(path),
    }));
    if (describedDocuments.some(({ description }) => !description)) {
      return yield* failAccountDataExportLoad("archive", "unreadable");
    }
    const manifest = {
      schemaVersion: accountDataExportSchemaVersion,
      generatedAt,
      sections: accountDataExportSections.map((section) => ({
        path: section.path,
        description: section.manifestDescription,
      })),
      documents: describedDocuments,
      assembledDuringRequest: true,
      nonAtomicityNote: accountDataExportNonAtomicityNote,
      completenessNote: accountDataExportCompletenessNote,
    };
    const bytes = yield* Effect.try(() =>
      buildZipArchive([
        {
          path: accountDataExportManifestPath,
          content: toJsonFile(manifest),
        },
        ...accountDataExportSections.map(({ path }) => ({
          path,
          content: toJsonFile(sections[path]),
        })),
        ...documents,
      ])
    ).pipe(
      Effect.catch(({ cause }) =>
        failAccountDataExportLoad("archive", "unreadable", cause)
      )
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
