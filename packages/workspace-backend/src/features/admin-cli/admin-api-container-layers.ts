import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { describeCalendarExpression } from "@deskohub/workspace-domain/features/email-campaigns/admin/calendar-expression-phrases";
import { CalendarExpressionPhrasing } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-calendar-preview";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { WorkspaceNexiLayer } from "../../shared/backend/config/nexi.config";
import { postHogRuntimeConfig } from "../../shared/backend/config/posthog.config";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { ContainerAvailabilityInventory } from "../../shared/container-availability-inventory";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { WorkerPaymentProviders } from "../../workers/payment-provider";
import { StandaloneAccessCodeAdministration } from "../access-codes/backend/standalone-access-code-administration.service";
import { StandaloneAccessCodeAttemptLogRepository } from "../access-codes/backend/standalone-access-code-attempt-log.repository";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerEmailLocaleService } from "../account/backend/customer-email-locale.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { InvoiceAdministrationService } from "../accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "../accounting/admin/manual-invoice-creation-requests.service";
import { invoiceCancellationNoticesLayer } from "../accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "../accounting/backend/reservation-invoice.service";
import { RestoredInvoicePlans } from "../accounting/backend/restored-invoice-plan";
import { InvoiceArchiveRepository } from "../accounting/invoice-archive.repository";
import { InvoiceCancellationService } from "../accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../accounting/invoice-email-delivery.repository";
import { AdministrationService } from "../administration/administration.service";
import { AdministrationCustomerDirectory } from "../administration/customer-directory.service";
import { PaymentAdministrationService } from "../administration/payment-administration.service";
import { withPreviewLocalPaymentAdministration } from "../administration/payment-administration-provider";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "../administration/posthog-reservation-history";
import { ReservationAccessAdministration } from "../administration/reservation-access-administration.service";
import { ReservationAdministrationService } from "../administration/reservation-administration.service";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { AdministratorRoster } from "../administrators/backend/administrator-roster.service";
import { LegacyAdministratorBackfill } from "../administrators/backend/legacy-administrator-backfill.service";
import { WorkspaceCheckoutAccessCodeService } from "../checkout/backend/access-code.service";
import { CheckoutAnalyticsLive } from "../checkout/backend/analytics/checkout-analytics-live";
import { FulfillmentLedger } from "../checkout/backend/fulfillment/fulfillment-ledger.repository";
import { WorkspaceCheckoutNetworkDetailsService } from "../checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "../checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { ReservationFulfillment } from "../checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "../checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "../checkout/backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "../checkout/backend/repositories/payment-refund.repository";
import { WorkspaceTableAssignmentService } from "../checkout/backend/reservation/workspace-table-assignment.service";
import { DiscountAdministration } from "../discounts/admin/discount-administration.service";
import { DiscountCacheInvalidationSettlement } from "../discounts/admin/discount-cache-invalidation-settlement";
import { CampaignOperations } from "../email-campaigns/backend/campaign-operations.service";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { PassChangeAdministration } from "../passes/admin/pass-change-administration.service";
import { PassWithdrawalAdministration } from "../passes/admin/pass-withdrawal-administration.service";
import { EntryPackWithdrawals } from "../passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "../reservation/backend/reservation-cancellation.service";
import { ReservationProductDetailsBackfill } from "../reservation/backend/reservation-product-details-backfill.service";
import { ReservationWithdrawalContracts } from "../reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "../reservation/backend/reservation-withdrawals";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../reservation/backend/workspace-reservation.service";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../reservation-invitees/backend/reservation-invitations.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WithdrawableContractFamilies } from "../withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "../withdrawal/backend/withdrawal-contract-readers";
import { WithdrawalEmails } from "../withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "../withdrawal/backend/withdrawal-recording";
import { AdministrationActionLog } from "./administration-action-log.service";
import { AdministrationRequestLedger } from "./administration-request-ledger.service";
import { CliAuthentication } from "./cli-authentication.service";
import { CliAuthenticationAdmission } from "./cli-authentication-admission.service";

/** What the Workspace API process shares with every admin request. */
export type AdminApiProcessServices =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts;

/** Enqueues the cache invalidation each discount mutation needs. */
export const adminApiDiscountSettlement =
  DiscountCacheInvalidationSettlement.pipe(
    Layer.provide(ConfiguredCloudTasksPublisher)
  );

const email = WorkspaceEmailLayer.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);

const seatingMap = SeatingMapReleaseGate.Live.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

const reservationService = WorkspaceReservationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      ContainerDotypos,
      seatingMap
    )
  )
);

const accountingEmail = Layer.merge(AccountingStorage.Live, email);

const cancellationNotices = invoiceCancellationNoticesLayer.pipe(
  Layer.provide(accountingEmail)
);

const invoiceEmails = InvoiceEmailDeliveryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      accountingEmail,
      InvoiceEmailDeliveryRepository.Default,
      cancellationNotices
    )
  )
);

const reservationInvoices = ReservationInvoiceService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      AccountingStorage.Live,
      ContainerDotypos,
      WorkspaceReservationRepository.Default,
      invoiceEmails
    )
  ),
  Layer.orDie
);

const invoiceCancellation = InvoiceCancellationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      AccountingStorage.Live,
      InvoiceEmailDeliveryRepository.Default,
      cancellationNotices
    )
  )
);

const doorAccessCodes = ReservationAccessService.Default.pipe(
  Layer.provide(
    Layer.merge(
      ReservationAccessRepository.WithSecureRandom,
      ContainerIgloohome
    )
  )
);

const invitations = ReservationInvitations.Default.pipe(
  Layer.provide(Layer.mergeAll(email, WorkspaceReservationRepository.Default)),
  Layer.provide(ReservationInvitees.Live)
);

const reservationEmails = WorkspaceReservationEmailService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      invitations,
      email,
      WorkspaceCheckoutNetworkDetailsService.Default,
      CustomerEmailLocaleService.Live
    )
  )
);

const fulfillment = ReservationFulfillment.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      reservationEmails,
      CheckoutAnalyticsLive,
      reservationInvoices,
      reservationService,
      WorkspaceCheckoutAccessCodeService.Default.pipe(
        Layer.provide(doorAccessCodes)
      ),
      WorkspaceReservationRepository.Default,
      CustomerEmailLocaleService.Live,
      FulfillmentLedger.Default,
      ReservationAuthorDirectory.Default,
      ContainerDotypos,
      seatingMap
    )
  )
);

/** Show local payment records without a Nexi connection on installed previews. */
const paymentAdministration = withPreviewLocalPaymentAdministration(
  PaymentAdministrationService.Default.pipe(Layer.provide(WorkspaceNexiLayer))
);

/** Refunds use the deployment stage's providers: Nexi in production, and
 * the mock provider too in preview and sandbox stages. */
const paymentRefunds = PaymentRefundService.Default.pipe(
  Layer.provide(PaymentRefundRepository.Default),
  Layer.provide(WorkerPaymentProviders)
);

const postHogHistoryConfig = Layer.effect(
  PostHogHistoryRuntimeConfig,
  Effect.gen(function* () {
    const { environment, serviceName } = yield* postHogRuntimeConfig;
    const optional = (name: string) =>
      Config.option(Config.NonEmptyString(name)).pipe(
        Effect.map(Option.getOrUndefined)
      );
    const apiKey = yield* optional("POSTHOG_API_KEY");
    const host = yield* optional("POSTHOG_API_HOST");
    const projectId = yield* Config.option(
      Config.schema(PostHogProjectId, "POSTHOG_PROJECT_ID")
    ).pipe(Effect.map(Option.getOrUndefined));
    return {
      environment,
      serviceName,
      ...(apiKey && { apiKey }),
      ...(host && { host }),
      ...(projectId && { projectId }),
    };
  }).pipe(Effect.orDie)
);

const administration = AdministrationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ContainerDotypos,
      WorkspaceReservationRepository.Default,
      paymentAdministration,
      PostHogReservationHistory.Default.pipe(
        Layer.provide(postHogHistoryConfig),
        Layer.provide(FetchHttpClient.layer)
      ),
      ReservationAuthorDirectory.Default,
      RestoredInvoicePlans.Default.pipe(Layer.provide(AccountingStorage.Live))
    )
  )
);

const reservationAdministration = (
  process: Layer.Layer<AdminApiProcessServices>
) =>
  ReservationAdministrationService.perOperationOver(
    Layer.mergeAll(
      reservationEmails,
      WorkspaceReservationRepository.Default,
      ContainerDotypos,
      WorkspaceFeatureFlagService.Default.pipe(
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      ),
      invoiceCancellation,
      PaidFulfillmentQueueService.Default.pipe(
        Layer.provide(ConfiguredCloudTasksPublisher)
      ),
      reservationInvoices,
      paymentRefunds,
      AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      ),
      doorAccessCodes,
      WorkspaceTableAssignmentService.WithoutPassDayMoves.pipe(
        Layer.provide(
          Layer.merge(WorkspaceReservationRepository.Default, ContainerDotypos)
        )
      )
    ).pipe(Layer.provideMerge(process))
  );

const reservationCancellation = ReservationCancellation.Default.pipe(
  Layer.provide(reservationService),
  Layer.provideMerge(WorkspaceReservationRepository.Default),
  Layer.provide(ContainerDotypos)
);

/**
 * Administrators retry a withdrawal's settlement, which reads the recorded
 * withdrawal and never the session's account, so no customer session is in
 * scope.
 */
const withdrawals = WithdrawalService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WithdrawalEmails.Default.pipe(Layer.provide(email)),
      WithdrawableContractFamilies.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationWithdrawals.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  reservationCancellation,
                  ReservationWithdrawalContracts.ForProvidedDotypos
                )
              ),
              Layer.provide(ContainerDotypos)
            ),
            EntryPackWithdrawals.Default.pipe(
              Layer.provide(reservationCancellation),
              Layer.provide(reservationService),
              Layer.provide(AccountingStorage.Live)
            ),
            UnlimitedPassWithdrawals.Default.pipe(
              Layer.provide(AccountingStorage.Live),
              Layer.provide(ContainerDotypos)
            )
          ).pipe(Layer.provide(withdrawalContractReaderFamilies))
        )
      ),
      WithdrawalRecording.Default.pipe(
        Layer.provide(withdrawalContractReaders),
        Layer.provide(CustomerAccountContactService.ForProvidedAuthentication)
      )
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          WithdrawalRepository.Default,
          CustomerAccountSections.ForProvidedAuthentication
        )
      )
    )
  ),
  Layer.provide(StandaloneFeatureFlagSourcesLayer),
  Layer.provide(CustomerAuthentication.NoSession)
);

const accessAdministration = (process: Layer.Layer<AdminApiProcessServices>) =>
  ReservationAccessAdministration.perOperation(
    ReservationAccessAdministration.Default.pipe(
      Layer.provide(doorAccessCodes),
      Layer.provide(reservationService),
      Layer.provide(fulfillment),
      Layer.provide(process),
      Layer.orDie
    )
  );

/** Phrases calendar previews with the administration Paraglide copy. */
const phrasedUsage = { trigger: "schedule", wait: "wait" } as const;

const calendarPhrasing = Layer.succeed(CalendarExpressionPhrasing, {
  describe: ({ expression, usage, locale }) =>
    describeCalendarExpression(expression, phrasedUsage[usage], locale),
});

/**
 * Provides every Workspace service the administration API reaches, from
 * backend layers and the container's own provider configuration, over the
 * process's shared database.
 */
export const provideAdminApiContainerServices =
  (process: Layer.Layer<AdminApiProcessServices>) =>
  <A, E, R>(layer: Layer.Layer<A, E, R>) => {
    // One layer value, so the memo map builds its shared set once.
    const reservationAdministrationLayer = reservationAdministration(process);
    return layer.pipe(
      Layer.provide(administration),
      Layer.provide(reservationAdministrationLayer),
      Layer.provide(
        PassWithdrawalAdministration.Default.pipe(
          Layer.provideMerge(withdrawals),
          Layer.merge(PassChangeAdministration.Default),
          Layer.provide(ContainerDotypos)
        )
      ),
      Layer.provide(
        ReservationProductDetailsBackfill.Default.pipe(
          Layer.provide(ContainerDotypos)
        )
      ),
      Layer.provide(AdministratorRoster.Default),
      Layer.provide(LegacyAdministratorBackfill.Live),
      Layer.provide(accessAdministration(process)),
      Layer.provide(
        Layer.mergeAll(
          DiscountAdministration.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                ContainerDotypos,
                ContainerGoogleCalendar,
                ContainerCalendarResources
              )
            )
          ),
          adminApiDiscountSettlement
        )
      ),
      Layer.provide(AccountRoleGrants.Live),
      Layer.provide(
        AdministrationCustomerDirectory.Default.pipe(
          Layer.provide(ContainerDotypos)
        )
      ),
      Layer.provide(
        InvoiceAdministrationService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              AccountingStorage.Live,
              InvoiceEmailDeliveryRepository.Default,
              InvoiceArchiveRepository.Live,
              invoiceCancellation,
              reservationAdministrationLayer,
              ManualInvoiceCreationRequests.Live,
              invoiceEmails,
              ContainerDotypos
            )
          )
        )
      ),
      Layer.provide(
        StandaloneAccessCodeAdministration.Default.pipe(
          Layer.provide(StandaloneAccessCodeAttemptLogRepository.Live),
          Layer.provide(ContainerIgloohome)
        )
      ),
      Layer.provide(
        Layer.merge(
          AdministrationRequestLedger.Live,
          AdministrationActionLog.Live
        )
      ),
      Layer.provide(CampaignOperations.Live),
      Layer.provide(
        Layer.mergeAll(
          calendarPhrasing,
          StandaloneFeatureFlagSourcesLayer,
          ContainerAvailabilityInventory
        )
      ),
      Layer.provide(ConfiguredCloudTasksPublisher),
      Layer.provide(CliAuthenticationAdmission.AdmittedAtEdge),
      Layer.provide(CliAuthentication.WithDependencies),
      // Administration reads and uploads reach the local file system.
      Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Layer.provideMerge(process)
    );
  };
