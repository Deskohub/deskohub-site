import type { ReservationHoldCleanupSchedule } from "@deskohub/workspace-domain/features/checkout/reservation-hold-cleanup-schedule";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  PayStateRejected,
  type PreparePaymentRetryRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { checkoutReservationAvailabilityRuntime } from "../reservation/availability-rpc-handlers";
import { callerAccessCookie } from "../reservation/backend/caller-access-cookie";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { OpenSpaceTableMoves } from "../team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../team-table/backend/team-table-hold-claims";
import {
  type AuthorizePaymentRetry,
  CheckoutPaymentRetryService,
  makeCheckoutPaymentRetry,
  toPaymentRetryStart,
} from "./backend/checkout/checkout-payment-retry.service";
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentRetryProviderCheck } from "./backend/checkout/payment-retry-provider-check";
import { PaymentRetryHoldService } from "./backend/holds/payment-retry-hold.service";
import type { ReservationHoldCleanupScheduleService } from "./backend/holds/reservation-hold-cleanup-queue.service";
import { UnpaidHoldRelease } from "./backend/holds/unpaid-hold-release.service";
import { isTestPaymentStage } from "./backend/payment/payment-provider-environment";
import { AttemptPromotionCodesRepository } from "./backend/repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { QrPaymentRepository } from "./backend/repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "./backend/reservation/workspace-table-assignment.service";
import {
  checkoutAccountAuthentication,
  checkoutDiscountRuntimeFor,
} from "./checkout-discount-runtime";
import { checkoutProviderLookup } from "./checkout-payment-lookup";
import { isCheckoutRefusal } from "./checkout-refusal";
import {
  type CheckoutRelease,
  decideCheckoutRelease,
} from "./checkout-release-decision";
import {
  collectHoldCleanup,
  enqueueCollectedHoldCleanup,
} from "./prepare-pay-state-runtime";
import {
  reservationPaymentAccount,
  reservationPaymentAuthorization,
} from "./reopen-payment-page-rpc";

/** A stored Nexi connection failure never authorizes a retry on an installed host. */
export const paymentRetryProviderCheck = (
  mockPayments: boolean,
  connectionFallback?: boolean
) =>
  Layer.unwrap(
    checkoutProviderLookup(mockPayments).pipe(
      Effect.map(({ lookup, installed, stage }) =>
        PaymentRetryProviderCheck.withLookup(
          Effect.succeed(lookup),
          Effect.succeed(
            !installed &&
              isTestPaymentStage(stage) &&
              mockPayments &&
              connectionFallback === true
          )
        )
      )
    )
  );

/**
 * What preparing a payment retry needs besides deciding who may retry and
 * reading the caller's account: the holds, provider check, pricing and
 * repositories, with the request's `release` decisions and hold cleanups
 * scheduled through `cleanup`.
 */
export const paymentRetryServices = <
  E,
  R,
  AuthenticationError,
  AuthenticationR,
  CleanupR,
>({
  release,
  mockPayments,
  connectionFallback,
  authorize,
  authentication,
  cleanup,
}: {
  readonly release: CheckoutRelease;
  readonly mockPayments: boolean;
  readonly connectionFallback?: boolean;
  readonly authorize: Effect.Effect<AuthorizePaymentRetry, never, R>;
  /** The customer the retry's discounts and referral read. */
  readonly authentication: Layer.Layer<
    CustomerAuthentication,
    AuthenticationError,
    AuthenticationR
  >;
  readonly cleanup: Layer.Layer<
    ReservationHoldCleanupScheduleService,
    E,
    CleanupR
  >;
}) => {
  const repositories = Layer.mergeAll(
    WorkspaceReservationRepository.Default,
    PaymentAttemptRepository.Default,
    LatePaymentRecoveryRepository.Default
  );
  const holds = PaymentRetryHoldService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        UnpaidHoldRelease.Default,
        WorkspaceTableAssignmentService.WithoutPassDayMoves,
        OpenSpaceTableMoves.Default,
        TeamTableHoldClaims.Default,
        cleanup,
        CoworkPassesReleaseGate.fromDecision(release.coworkPasses)
      )
    ),
    Layer.provide(checkoutReservationAvailabilityRuntime(release))
  );
  return makeCheckoutPaymentRetry(authorize).pipe(
    Layer.provide(
      Layer.mergeAll(
        holds,
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(AccountingSnapshotKeyService.Default)
        ),
        paymentRetryProviderCheck(mockPayments, connectionFallback),
        AttemptPromotionCodesRepository.Default,
        QrPaymentRepository.Default,
        CustomerAccountLinkRepository.Default,
        ReservationInvitees.OverDatabaseAndKeys.pipe(
          Layer.provide(ReservationInviteeEmailKeys.OverSealedStateKeys)
        ),
        checkoutDiscountRuntimeFor(release, authentication)
      )
    ),
    Layer.provide(PayableCheckout.Default),
    Layer.provide(SealedStateKeys.Default),
    Layer.provide(repositories),
    Layer.provide(ContainerDotypos)
  );
};

export const preparePaymentRetryRpc = Effect.fnUntraced(function* (
  input: typeof PreparePaymentRetryRequest.Type
) {
  const { locale } = yield* Caller;
  const orderId = workspaceReservationIdSchema.make(input.orderId);
  const accessCookie = yield* callerAccessCookie(orderId);
  const schedules: ReservationHoldCleanupSchedule[] = [];
  const release = yield* decideReleaseForCaller(decideCheckoutRelease);
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const retries = yield* CheckoutPaymentRetryService;
      const result = yield* retries.prepare({ locale, orderId, accessCookie });
      return { retry: toPaymentRetryStart(result) };
    }).pipe(
      Effect.provide(
        paymentRetryServices({
          release,
          mockPayments: input.mockPayments === true,
          connectionFallback: input.connectionFallback === true,
          authorize: reservationPaymentAuthorization,
          authentication: checkoutAccountAuthentication,
          cleanup: collectHoldCleanup(schedules),
        }).pipe(Layer.provide(reservationPaymentAccount))
      ),
      Effect.tap(() => enqueueCollectedHoldCleanup(schedules)),
      answerFailure(
        () => new PayStateRejected(),
        // Without a cause, the reservation's hold is still being released.
        (error) =>
          isCheckoutRefusal(error) ||
          (error._tag === "PaymentRetryUnavailableError" &&
            error.cause === undefined)
      )
    )
  );
});
