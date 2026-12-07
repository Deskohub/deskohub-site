import { Effect, Layer } from "effect";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../../shared/backend/config/igloohome.config";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerEmailLocaleService } from "../account/backend/customer-email-locale.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "../accounting/backend/reservation-invoice.service";
import { InvoiceCancellationService } from "../accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../accounting/invoice-email-delivery.repository";
import { AdministrationActionLog } from "../admin-cli/administration-action-log.service";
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
import { getProviderRuntime } from "../checkout/checkout-payment-runtime";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { EntryPackWithdrawals } from "../passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "../reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "../reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "../reservation/backend/reservation-withdrawals";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../reservation/backend/workspace-reservation.service";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { WithdrawableContractFamilies } from "../withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "../withdrawal/backend/withdrawal-contract-readers";
import { WithdrawalEmails } from "../withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "../withdrawal/backend/withdrawal-recording";
import { ReservationAccessAdministration } from "./reservation-access-administration.service";
import { ReservationAdministrationService } from "./reservation-administration.service";
import { ReservationRestorationService } from "./reservation-restoration.service";

/*
 * The services behind the reservation administration writes, over the API's
 * own providers. Handlers provide these per call, so a process without
 * Dotypos, Igloohome, Nexi, email or Cloud Tasks configuration still starts,
 * and only the call that needs one fails.
 */

/** The release decisions the API reads without the Next app's flag cache. */
const seatingMapReleaseGate = SeatingMapReleaseGate.Default.pipe(
  Layer.provide(WorkspaceFeatureFlagService.Default),
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

const email = WorkspaceEmailLayer.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);

const accountingStorage = AccountingStorage.Default.pipe(
  Layer.provide(AccountingSnapshotKeyService.Default)
);

const invoiceCancellationNotices = invoiceCancellationNoticesLayer.pipe(
  Layer.provide(Layer.merge(accountingStorage, email))
);

const invoiceEmailDelivery = InvoiceEmailDeliveryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      accountingStorage,
      email,
      InvoiceEmailDeliveryRepository.Default,
      invoiceCancellationNotices
    )
  )
);

const reservationInvoices = ReservationInvoiceService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      accountingStorage,
      invoiceEmailDelivery,
      WorkspaceReservationRepository.Default
    )
  )
);

const reservationAccess = ReservationAccessService.Default.pipe(
  Layer.provide(
    Layer.merge(
      ReservationAccessRepository.WithSecureRandom,
      WorkspaceIgloohomeLayer
    )
  )
);

const reservationInvitations = ReservationInvitations.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationInvitees.OverDatabaseAndKeys.pipe(
        Layer.provide(ReservationInviteeEmailKeys.OverSealedStateKeys),
        Layer.provide(SealedStateKeys.Default)
      ),
      WorkspaceReservationRepository.Default,
      email
    )
  )
);

const reservationEmail = WorkspaceReservationEmailService.Default.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      reservationInvitations,
      email,
      WorkspaceCheckoutNetworkDetailsService.Default,
      CustomerEmailLocaleService.Default
    )
  )
);

/** Refunds reach whichever provider took each payment, mock attempts included outside production. */
const paymentRefunds = Layer.unwrap(
  Effect.map(getProviderRuntime("mock"), ({ providers }) =>
    PaymentRefundService.Default.pipe(
      Layer.provide(PaymentRefundRepository.Default),
      Layer.provide(providers)
    )
  )
);

const reservations = WorkspaceReservationService.Default.pipe(
  Layer.provide(seatingMapReleaseGate),
  Layer.provide(WorkspaceReservationRepository.Default)
);

/**
 * Cancellation and restore. Built on each call, so each builds its own
 * release decision, as `perOperationOver` arranges for a process-wide build.
 */
export const reservationAdministration =
  ReservationAdministrationService.Default.pipe(
    Layer.provide(ReservationRestorationService.Default),
    Layer.provide(WorkspaceReservationService.Default),
    Layer.provide(seatingMapReleaseGate),
    Layer.provide(
      Layer.mergeAll(
        reservationEmail,
        WorkspaceReservationRepository.Default,
        WorkspaceFeatureFlagService.Default.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        ),
        InvoiceCancellationService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              accountingStorage,
              InvoiceEmailDeliveryRepository.Default,
              invoiceCancellationNotices
            )
          )
        ),
        PaidFulfillmentQueueService.Default.pipe(
          Layer.provide(ConfiguredCloudTasksPublisher)
        ),
        reservationInvoices,
        paymentRefunds,
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(AccountingSnapshotKeyService.Default)
        ),
        reservationAccess,
        WorkspaceTableAssignmentService.Default.pipe(
          Layer.provide(WorkspaceReservationRepository.Default)
        )
      ).pipe(Layer.provideMerge(ContainerDotypos))
    )
  );

/** Door access recovery over the API's Igloohome and fulfillment. */
export const reservationAccessAdministration =
  ReservationAccessAdministration.Default.pipe(
    Layer.provide(reservationAccess),
    Layer.provide(reservations),
    Layer.provide(
      ReservationFulfillment.Default.pipe(
        Layer.provide(reservationEmail),
        Layer.provide(CheckoutAnalyticsLive),
        Layer.provide(reservationInvoices),
        Layer.provide(reservations),
        Layer.provide(
          WorkspaceCheckoutAccessCodeService.Default.pipe(
            Layer.provide(reservationAccess)
          )
        ),
        Layer.provide(WorkspaceReservationRepository.Default),
        Layer.provide(FulfillmentLedger.Default),
        Layer.provide(ReservationAuthorDirectory.Default),
        Layer.provide(seatingMapReleaseGate)
      )
    ),
    Layer.provide(ContainerDotypos)
  );

/**
 * An administrator settles a customer's withdrawal on the customer's behalf,
 * so the account section rechecks only that the account exists and reads no
 * session.
 */
const noSession = Layer.succeed(CustomerAuthentication, {
  currentUser: Effect.succeed(null),
});

/** Withdrawal settlement and the administration action it records. */
export const reservationWithdrawalSettlement = Layer.mergeAll(
  WithdrawalService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WithdrawalEmails.Default.pipe(Layer.provide(email)),
        WithdrawableContractFamilies.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              ReservationWithdrawals.Default.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ReservationCancellation.Default.pipe(
                      Layer.provide(reservations),
                      Layer.provideMerge(WorkspaceReservationRepository.Default)
                    ),
                    ReservationWithdrawalContracts.ForProvidedDotypos
                  )
                )
              ),
              EntryPackWithdrawals.Default.pipe(
                Layer.provide(
                  ReservationCancellation.Default.pipe(
                    Layer.provide(reservations),
                    Layer.provide(WorkspaceReservationRepository.Default)
                  )
                ),
                Layer.provide(reservations),
                Layer.provide(accountingStorage)
              ),
              UnlimitedPassWithdrawals.Default.pipe(
                Layer.provide(accountingStorage)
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
        ),
        Layer.provide(noSession)
      )
    ),
    Layer.provide(ContainerDotypos)
  ),
  AdministrationActionLog.Default
);
