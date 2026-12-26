import { Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountReservationOwnership } from "../account/backend/customer-account-reservation-ownership";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { ReviewSandboxHistory } from "../account/backend/customer-reservation-history.service";
import { CustomerReservationHistoryWithAccessService } from "../account/backend/customer-reservation-history-with-access.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { ReservationInvoicePdfService } from "../accounting/backend/reservation-invoice-pdf.service";
import { WorkspaceCheckoutAccessCodeService } from "../checkout/backend/access-code.service";
import { CheckoutPaymentPageService } from "../checkout/backend/checkout/checkout-payment-page.service";
import { CheckoutStatusService } from "../checkout/backend/checkout/checkout-status.service";
import { PaymentPageProviderStatus } from "../checkout/backend/checkout/payment-page-provider-status";
import { ReservationHoldCleanupScheduleService } from "../checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { ContainerCheckoutStatus } from "../checkout/checkout-status-container";
import { paymentRetryServices } from "../checkout/prepare-payment-retry-rpc";
import { checkoutProviderLookup } from "../checkout/reopen-payment-page-rpc";
import { decideDiscountReleaseGates } from "../discounts/discount-release-decision";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { OfficeReleaseGateForRun } from "../office/backend/office-release-gate-run";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../passes/backend/cowork-passes-release-gate";
import { EntryPackWithdrawals } from "../passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../passes/backend/unlimited-pass-withdrawals";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { OvernightStayReleaseGateForRun } from "../reservation/backend/overnight-stay-release-gate-run";
import { ReservationAccessService } from "../reservation/backend/reservation-access.service";
import { ReservationAuthorizationService } from "../reservation/backend/reservation-authorization.service";
import { ReservationCancellation } from "../reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "../reservation/backend/reservation-withdrawal-contracts";
import {
  ReservationWithdrawalAvailability,
  ReservationWithdrawals,
} from "../reservation/backend/reservation-withdrawals";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../reservation/backend/workspace-reservation.service";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService as DoorAccessCodes } from "../reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInviteeNoticeTransport } from "../reservation-invitees/backend/reservation-invitee-notice-transport";
import { ReservationInviteeNoticeWorker } from "../reservation-invitees/backend/reservation-invitee-notice-worker";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { TeamTableReleaseGateForRun } from "../team-table/backend/team-table-release-gate-run";
import { WithdrawableContractFamilies } from "../withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "../withdrawal/backend/withdrawal-contract-readers";
import { WithdrawalEmails } from "../withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "../withdrawal/backend/withdrawal-recording";
import { WithdrawalReleaseGateForRun } from "../withdrawal/backend/withdrawal-release-gate-run";
import { CustomerInvitedReservationsService } from "./customer-invited-reservations.service";
import {
  CustomerReservationLayers,
  type CustomerReservationServiceLayers,
} from "./customer-reservation-layers";

/*
 * Every provider here (Dotypos, Google Calendar, Igloohome, the payment
 * providers, Resend, Cloud Tasks) reads its Config when a request builds
 * it, so the API process starts without provider settings. Release gates
 * decide from the standalone flag sources, once per request.
 */

/** Gives a request's release gates the API process's flag sources. */
const withFlagSources = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(Layer.provide(StandaloneFeatureFlagSourcesLayer));

const seatingMap = SeatingMapReleaseGate.Live;

const email = WorkspaceEmailLayer.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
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

const reservationAuthorization = ReservationAuthorizationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      CustomerAccountReservationOwnership.ForProvidedAuthentication,
      WorkspaceReservationRepository.Default,
      ReviewSandbox.Default,
      ReservationInvitees.Live
    )
  )
);

const doorAccessCodes = WorkspaceCheckoutAccessCodeService.Default.pipe(
  Layer.provide(
    DoorAccessCodes.Default.pipe(
      Layer.provide(
        Layer.merge(
          ReservationAccessRepository.WithSecureRandom,
          ContainerIgloohome
        )
      )
    )
  )
);

const accessWith = <E>(
  authorization: Layer.Layer<ReservationAuthorizationService, E>
) =>
  ReservationAccessService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        authorization,
        ContainerDotypos,
        doorAccessCodes
      )
    )
  );

/** Order statuses alone, keeping the status wiring's other services private. */
/** The checkout status of a reservation, as the container reads it. */
export const ContainerCheckoutStatusService = Layer.effect(
  CheckoutStatusService,
  Effect.service(CheckoutStatusService)
).pipe(Layer.provide(withFlagSources(ContainerCheckoutStatus)));

const reviewSandboxHistory = ReviewSandboxHistory.FromSandbox.pipe(
  Layer.provide(ReviewSandbox.Default)
);

const noticeWorker = ReservationInviteeNoticeWorker.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationInvitations.Default.pipe(Layer.provide(email)),
      ReservationInviteeNoticeTransport.Live.pipe(
        Layer.provide(WorkspaceServerAnalyticsLayer)
      ),
      SealedStateKeys.Default,
      reservationService,
      WithdrawalRepository.Default
    ).pipe(
      Layer.provideMerge(ReservationInvitees.Live),
      Layer.provideMerge(WorkspaceReservationRepository.Default)
    )
  )
);

const cancellation = ReservationCancellation.Default.pipe(
  Layer.provide(reservationService),
  Layer.provideMerge(WorkspaceReservationRepository.Default),
  Layer.provide(ContainerDotypos)
);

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
                  cancellation,
                  ReservationWithdrawalContracts.ForProvidedDotypos
                )
              ),
              Layer.provide(ContainerDotypos)
            ),
            EntryPackWithdrawals.Default.pipe(
              Layer.provide(cancellation),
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
  )
);

/** The checkout release decisions a payment retry reads, decided from flags. */
const paymentRetryRelease = Effect.gen(function* () {
  const discounts = yield* decideDiscountReleaseGates;
  return {
    ...discounts,
    referrals: yield* ReferralReleaseGate.isOpen,
    coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
    office: yield* OfficeReleaseGate.isOpen,
    teamTable: yield* TeamTableReleaseGate.isOpen,
    overnight: yield* OvernightStayReleaseGate.isOpen,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      WorkspaceFeatureFlagService.Default,
      ReferralReleaseGateForRun,
      CoworkPassesReleaseGateForRun,
      OfficeReleaseGateForRun,
      TeamTableReleaseGateForRun,
      OvernightStayReleaseGateForRun
    )
  )
);

const paymentRetryWith = <E>(
  authorization: Layer.Layer<ReservationAuthorizationService, E>
) =>
  Layer.unwrap(
    Effect.map(paymentRetryRelease, (release) =>
      paymentRetryServices({
        release,
        mockPayments: false,
        authorize: Effect.map(
          ReservationAuthorizationService,
          (service) => (input) =>
            service.authorize({ ...input, permission: "retry-payment" })
        ),
        authentication: Layer.effect(
          CustomerAuthentication,
          Effect.service(CustomerAuthentication)
        ),
        cleanup: ReservationHoldCleanupScheduleService.Default.pipe(
          Layer.provide(ConfiguredCloudTasksPublisher)
        ),
      })
    )
  ).pipe(
    Layer.provide(authorization),
    Layer.provide(CustomerAccountLinkRepository.Default)
  );

const paymentPageWith = <E>(
  authorization: Layer.Layer<ReservationAuthorizationService, E>
) =>
  CheckoutPaymentPageService.withAuthorization(
    Effect.map(
      ReservationAuthorizationService,
      ({ authorize }) =>
        (input) =>
          authorize({ ...input, permission: "open-payment-page" })
    )
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        authorization,
        CheckoutPaymentPageService.repositories,
        Layer.unwrap(
          Effect.map(checkoutProviderLookup(false), ({ lookup, timeout }) =>
            PaymentPageProviderStatus.withProviderLookup(
              timeout,
              Effect.succeed(lookup)
            )
          )
        )
      )
    )
  );

/**
 * The container's reservation Layers over the process's database, advisory
 * lock and review accounts in `shared`.
 */
const containerLayers = (
  shared: Layer.Layer<
    WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
  >
): CustomerReservationServiceLayers => {
  const over = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
    layer.pipe(Layer.provide(shared));
  // An invitation operation also reads the database and its lock itself.
  const alongside = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
    layer.pipe(Layer.provideMerge(shared));
  return {
    orderLocale: (orderId) =>
      Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
        reservations.findById(orderId)
      ).pipe(
        Effect.map((reservation) => reservation?.locale ?? null),
        Effect.provide(over(WorkspaceReservationRepository.Default))
      ),
    currentAccount: over(CurrentCustomerAccount.ForProvidedAuthentication),
    history: (authorization) =>
      over(
        CustomerReservationHistoryWithAccessService.fromAccess(
          ReservationAccessService
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              ContainerDotypos,
              CustomerAccountLinkRepository.Default,
              ReservationAuthorDirectory.Default,
              reviewSandboxHistory,
              accessWith(authorization),
              withFlagSources(
                ReservationWithdrawalAvailability.ForProvidedGate.pipe(
                  Layer.provide(WithdrawalReleaseGateForRun)
                )
              )
            )
          )
        )
      ),
    authorization: over(reservationAuthorization),
    invitedReservations: (access, account) =>
      over(
        CustomerInvitedReservationsService.withAccess(access, account).pipe(
          Layer.provide(ContainerDotypos)
        )
      ),
    invitationResend: alongside(
      withFlagSources(
        Layer.mergeAll(
          reservationService,
          noticeWorker,
          WithdrawalRepository.Default
        ).pipe(
          Layer.provideMerge(
            Layer.merge(
              WorkspaceReservationRepository.Default,
              ReservationInvitees.Live
            )
          )
        )
      )
    ),
    invitationAdd: alongside(
      withFlagSources(
        Layer.mergeAll(
          ReservationInviteeEmailKeys.Live,
          reservationService,
          noticeWorker,
          WithdrawalRepository.Default
        ).pipe(
          Layer.provideMerge(
            Layer.merge(
              WorkspaceReservationRepository.Default,
              ReservationInvitees.Live
            )
          )
        )
      )
    ),
    checkoutStatus: over(ContainerCheckoutStatusService),
    paymentPage: (authorization) => over(paymentPageWith(authorization)),
    paymentRetry: (authorization) =>
      over(withFlagSources(paymentRetryWith(authorization))),
    access: (authorization) => over(accessWith(authorization)),
    withdrawals: over(
      withFlagSources(Layer.mergeAll(withdrawals, WithdrawalReleaseGateForRun))
    ),
    withdrawalRecords: over(WithdrawalRepository.Default),
    invoice: (authorization) =>
      over(
        ReservationInvoicePdfService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              authorization,
              AccountingStorage.Live,
              WorkspaceReservationRepository.Default
            )
          )
        )
      ),
  };
};

/**
 * The reservation Layers the API container serves the customer API with,
 * built from backend services alone. It leaves the database, its advisory
 * lock and the review accounts to the process's `WorkspaceBackendLive`.
 */
export const CustomerReservationContainerLayers = Layer.effect(
  CustomerReservationLayers,
  Effect.map(
    Effect.context<
      WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
    >(),
    (process) => containerLayers(Layer.succeedContext(process))
  )
);
