import { hasSettledCheckoutPayment } from "@deskohub/workspace-domain/features/checkout/checkout-status-kind";
import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type CheckoutStatusPageRequest,
  CheckoutStatusUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { isStatusViewerSignedOut } from "../account/backend/current-customer-account";
import { findOrderKind } from "../order/backend/order-kind";
import { callerReferrals } from "../referrals/caller-referrals";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { readReviewSandboxStatus } from "../review-accounts/backend/review-sandbox.service";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { reservationPaymentAccount } from "./reopen-payment-page-rpc";
import {
  encodeStatus,
  refreshReservationStatusRpc,
} from "./reservation-status-rpc";

const forgetReferral = Effect.fn("checkout.statusPage.forgetReferral")(
  function* (
    code: string | undefined,
    snapshot: typeof Schema.JsonObject.Type
  ) {
    if (code === undefined) return false;
    const status = yield* Schema.decodeUnknownEffect(
      checkoutStatusSnapshotSchema
    )(snapshot);
    if (
      !hasSettledCheckoutPayment(
        status.status,
        status.status === "reservation_cancelled"
          ? status.paymentStatus
          : undefined
      )
    )
      return false;
    return yield* Effect.flatMap(RememberedReferral, (remembered) =>
      remembered.isSettled({ kind: "order", paid: true })
    ).pipe(
      Effect.provide(
        RememberedReferral.fromClient(code).pipe(Layer.provide(callerReferrals))
      ),
      catchRecoverableCause(() =>
        Effect.as(
          Effect.logWarning("Remembered referral code unavailable"),
          false
        )
      )
    );
  }
);

/** Only an authorized status viewer may read a refund. Its visibility outlives the offer gate. */
const readRefund = (id: WorkspaceReservationId) =>
  Effect.flatMap(WithdrawalRepository, (repo) =>
    repo.findByContract({ kind: "reservation", id })
  ).pipe(
    Effect.provide(WithdrawalRepository.Default),
    Effect.map(Option.map(({ refundAmount }) => refundAmount)),
    catchRecoverableCause(() =>
      Effect.as(
        Effect.logWarning("Recorded withdrawal could not be read"),
        Option.none()
      )
    )
  );

/**
 * The installed website selects the page on the database that owns the order.
 * A pass uses its own authenticated reader. An absent row may still be a review
 * account's reservation, so only the reservation authorization decides access.
 */
export const checkoutStatusPageRpc = Effect.fn("Checkout.statusPage")(
  function* (input: typeof CheckoutStatusPageRequest.Type) {
    if ((yield* findOrderKind(input.orderId)) === "pass-purchase") {
      return { result: { kind: "pass-purchase" as const }, invalidated: [] };
    }
    const { result, invalidated } = yield* refreshReservationStatusRpc(input);
    const orderId = workspaceReservationIdSchema.make(input.orderId);
    const page = {
      kind: "reservation" as const,
      analytics: result.analytics,
      status: result.status,
      signInRequired: false,
    };
    if (result.authorized && result.status.status !== "not_found") {
      const recorded = yield* readRefund(orderId);
      const settled = yield* forgetReferral(input.referralCode, page.status);
      return {
        result: {
          ...page,
          ...(settled && { forgetReferral: true as const }),
          ...(Option.isSome(recorded) && { recordedRefund: recorded.value }),
        },
        invalidated,
      };
    }
    if (result.authorized) {
      const review = yield* readReviewSandboxStatus({
        orderId,
        returnOutcome: input.returnOutcome,
      });
      if (Option.isSome(review)) {
        return {
          result: {
            ...page,
            reviewSandbox: true as const,
            status: yield* encodeStatus(review.value),
          },
          invalidated,
        };
      }
    }
    const signInRequired = yield* isStatusViewerSignedOut().pipe(
      Effect.provide(reservationPaymentAccount)
    );
    return { result: { ...page, signInRequired }, invalidated };
  },
  answerFailure(() => new CheckoutStatusUnavailable())
);
