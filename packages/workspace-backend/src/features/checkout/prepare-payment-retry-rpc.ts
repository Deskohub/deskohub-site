import {
  type ReservationHoldCleanupSchedule,
  reservationHoldCleanupScheduleSchema,
} from "@deskohub/workspace-domain/features/checkout/reservation-hold-cleanup-schedule";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  PayStateRejected,
  type PreparePaymentRetryRequest,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Match, Redacted, Schema } from "effect";
import { Cookies } from "effect/http";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { readAccountingSnapshotKeys } from "../accounting/accounting-snapshot-key.service";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { checkoutReservationAvailabilityRuntime } from "../reservation/availability-rpc-handlers";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { OpenSpaceTableMoves } from "../team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../team-table/backend/team-table-hold-claims";
import {
  CheckoutPaymentRetryService,
  makeCheckoutPaymentRetry,
} from "./backend/checkout/checkout-payment-retry.service";
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentRetryProviderCheck } from "./backend/checkout/payment-retry-provider-check";
import { PaymentRetryHoldService } from "./backend/holds/payment-retry-hold.service";
import { UnpaidHoldRelease } from "./backend/holds/unpaid-hold-release.service";
import { AttemptPromotionCodesRepository } from "./backend/repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { WorkspaceTableAssignmentService } from "./backend/reservation/workspace-table-assignment.service";
import { checkoutDiscountRuntime } from "./checkout-discount-runtime";
import { collectHoldCleanup } from "./prepare-pay-state-runtime";
import {
  checkoutProviderLookup,
  reservationPaymentAccount,
  reservationPaymentAuthorization,
} from "./reopen-payment-page-rpc";

const keys = Layer.unwrap(
  Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
    Effect.map((keyRing) =>
      SealedStateKeys.fromConfiguration(Redacted.value(keyRing))
    )
  )
);

const services = (
  { release, mockPayments }: typeof PreparePaymentRetryRequest.Type,
  schedules: ReservationHoldCleanupSchedule[]
) => {
  const repositories = Layer.mergeAll(
    WorkspaceReservationRepository.Default,
    PaymentAttemptRepository.Default,
    LatePaymentRecoveryRepository.Default
  );
  const holds = PaymentRetryHoldService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        UnpaidHoldRelease.Default,
        WorkspaceTableAssignmentService.Default,
        OpenSpaceTableMoves.Default,
        TeamTableHoldClaims.Default,
        collectHoldCleanup(schedules),
        Layer.succeed(CoworkPassesReleaseGate, {
          isOpen: Effect.succeed(release.coworkPasses),
          decision: Effect.succeed(release.coworkPasses),
        })
      )
    ),
    Layer.provide(checkoutReservationAvailabilityRuntime(release))
  );
  return makeCheckoutPaymentRetry(reservationPaymentAuthorization).pipe(
    Layer.provide(
      Layer.mergeAll(
        holds,
        reservationPaymentAccount,
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(readAccountingSnapshotKeys)
        ),
        PaymentRetryProviderCheck.withLookup(
          checkoutProviderLookup(mockPayments === true).pipe(
            Effect.map(({ lookup }) => lookup)
          )
        ),
        AttemptPromotionCodesRepository.Default,
        CustomerAccountLinkRepository.Default,
        ReservationInvitees.Live.pipe(
          Layer.provide(ReservationInviteeEmailKeys.Live)
        ),
        checkoutDiscountRuntime(release)
      )
    ),
    Layer.provide(PayableCheckout.Default),
    Layer.provide(keys),
    Layer.provide(repositories),
    Layer.provide(ContainerDotypos)
  );
};

export const preparePaymentRetryRpc = Effect.fnUntraced(function* (
  input: typeof PreparePaymentRetryRequest.Type
) {
  const { locale, cookie } = yield* Caller;
  const orderId = workspaceReservationIdSchema.make(input.orderId);
  const accessCookie = Cookies.parseHeader(cookie ?? "")[
    getReservationAccessCookieName(orderId)
  ];
  const schedules: ReservationHoldCleanupSchedule[] = [];
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const retries = yield* CheckoutPaymentRetryService;
      const result = yield* retries.prepare({ locale, orderId, accessCookie });
      const retry = Match.value(result).pipe(
        Match.discriminatorsExhaustive("state")({
          ready: ({ payState }) => ({
            state: "ready" as const,
            payUrl: payState.freshPayUrl,
          }),
          spot_unavailable: () => ({ state: "spot_unavailable" as const }),
          payment_settling: () => ({ state: "payment_settling" as const }),
          not_found: () => ({ state: "refused" as const }),
          not_retryable: () => ({ state: "refused" as const }),
        })
      );
      const cleanup = yield* Schema.encodeEffect(
        Schema.Array(reservationHoldCleanupScheduleSchema)
      )(schedules);
      return { retry, cleanup };
    }).pipe(
      Effect.provide(services(input, schedules)),
      Effect.mapError(() => new PayStateRejected())
    )
  );
});
