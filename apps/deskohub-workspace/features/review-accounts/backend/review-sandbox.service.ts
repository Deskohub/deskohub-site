import {
  getHoldTotal,
  type ReviewSandboxError,
  type ReviewSandboxHoldRequest,
  type ReviewSandboxHoldResult,
  ReviewSandboxHolds,
} from "@deskohub/workspace-backend/features/review-accounts/backend/review-sandbox-holds";

export type { ReviewSandboxHoldRequest } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sandbox-holds";

import { and, eq, isNull } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  customerAccounts,
  type ReviewAccountHold,
  reviewAccountHolds,
} from "@/db/schema";
import type { CustomerReservationHistory } from "@/features/account/contracts";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type {
  CheckoutStatusReturnOutcome,
  CheckoutStatusViewModel,
} from "@/features/checkout/backend/checkout/checkout-status.service";
import {
  StoredReservationDetails,
  type WithStoredReservationDetails,
  type WorkspaceReservationDetailsMalformedError,
} from "@/features/reservation/backend/stored-reservation-details.server";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { currentInstant } from "@/shared/utils/temporal";
import {
  toReviewSandboxHistory,
  toReviewSandboxStatus,
} from "./review-sandbox-projection";
import {
  getReviewSampleReservations,
  isReviewSampleOrderId,
  type ReviewSandboxReservation,
} from "./review-sandbox-reservation";

/** A booking's normalized reservation, as the checkout prepares it. */
interface IReviewSandbox {
  /**
   * Holds a review account's selection without reserving anything: the same
   * selection returns its open hold, and a new one in the same checkout
   * session cancels the session's open hold first. Run it under the
   * account lock, which serializes an account's bookings.
   */
  readonly prepareHold: (
    request: ReviewSandboxHoldRequest
  ) => Effect.Effect<ReviewSandboxHoldResult, ReviewSandboxError>;
  /** The account's samples and simulated holds as its reservation history. */
  readonly history: (
    accountId: CustomerAccountId
  ) => Effect.Effect<CustomerReservationHistory, ReviewSandboxError>;
  /**
   * The status of a sandbox order of any review account. Callers authorize
   * the order first, as for any reservation.
   */
  readonly status: (input: {
    readonly orderId: WorkspaceReservationId;
    readonly returnOutcome: CheckoutStatusReturnOutcome;
  }) => Effect.Effect<
    Option.Option<CheckoutStatusViewModel>,
    ReviewSandboxError | WorkspaceReservationDetailsMalformedError
  >;
  /** Whether the order is one of the account's samples or holds. */
  readonly isOrderOf: (input: {
    readonly accountId: CustomerAccountId;
    readonly orderId: WorkspaceReservationId;
  }) => Effect.Effect<boolean, ReviewSandboxError>;
}

/** The review accounts' booking sandbox. */
export class ReviewSandbox extends Context.Service<
  ReviewSandbox,
  IReviewSandbox
>()("@deskohub-workspace/review-accounts/ReviewSandbox") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      const { prepareHold } = yield* ReviewSandboxHolds;

      const listHolds = (accountId: CustomerAccountId) =>
        db
          .select()
          .from(reviewAccountHolds)
          .where(eq(reviewAccountHolds.accountId, accountId));

      const history = Effect.fn("ReviewSandbox.history")(function* (
        accountId: CustomerAccountId
      ) {
        const now = yield* currentInstant;
        const holds = yield* listHolds(accountId);
        return toReviewSandboxHistory(
          [
            ...getReviewSampleReservations(accountId, now),
            // Like a recorded history, it shows less, not fails: a hold
            // whose document is malformed is left out.
            ...holds.flatMap((hold) =>
              Option.toArray(
                Option.map(
                  StoredReservationDetails.project(hold.reservationDetails),
                  (reservationDetails) =>
                    toSandboxReservation({ ...hold, reservationDetails }, now)
                )
              )
            ),
          ],
          now
        );
      });

      const findHold = (orderId: WorkspaceReservationId) =>
        db
          .select()
          .from(reviewAccountHolds)
          .where(eq(reviewAccountHolds.id, orderId))
          .limit(1)
          .pipe(Effect.map((rows) => Option.fromNullishOr(rows[0])));

      // Review accounts are the handful of app-directory reviewers, so
      // checking every one's samples stays cheap; only sample IDs get here.
      const findSample = Effect.fn("ReviewSandbox.findSample")(function* (
        orderId: WorkspaceReservationId,
        now: Temporal.Instant
      ) {
        const accounts = yield* db
          .select({ id: customerAccounts.id })
          .from(customerAccounts)
          .where(
            and(
              eq(customerAccounts.review, true),
              isNull(customerAccounts.deletedAt)
            )
          );
        return Option.fromNullishOr(
          accounts
            .flatMap(({ id }) => getReviewSampleReservations(id, now))
            .find((sample) => sample.orderId === orderId)
        );
      });

      const status = Effect.fn("ReviewSandbox.status")(function* (input: {
        readonly orderId: WorkspaceReservationId;
        readonly returnOutcome: CheckoutStatusReturnOutcome;
      }) {
        const now = yield* currentInstant;
        // Like a recorded reservation's status, a hold whose document is
        // malformed fails the lookup with the hold's order ID.
        const reservation = isReviewSampleOrderId(input.orderId)
          ? yield* findSample(input.orderId, now)
          : yield* Effect.transposeOption(
              Option.map(yield* findHold(input.orderId), (hold) =>
                StoredReservationDetails.decodeRow(hold).pipe(
                  Effect.map((decoded) => toSandboxReservation(decoded, now))
                )
              )
            );
        return Option.map(reservation, (found) =>
          toReviewSandboxStatus(found, input.returnOutcome)
        );
      });

      const isOrderOf = Effect.fn("ReviewSandbox.isOrderOf")(function* (input: {
        readonly accountId: CustomerAccountId;
        readonly orderId: WorkspaceReservationId;
      }) {
        if (isReviewSampleOrderId(input.orderId)) {
          const now = yield* currentInstant;
          return getReviewSampleReservations(input.accountId, now).some(
            (sample) => sample.orderId === input.orderId
          );
        }
        const hold = yield* findHold(input.orderId);
        return Option.exists(
          hold,
          (found) => found.accountId === input.accountId
        );
      });

      return {
        prepareHold,
        history,
        status,
        isOrderOf,
      } satisfies IReviewSandbox;
    })
  ).pipe(Layer.provide(ReviewSandboxHolds.Default));

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

const toSandboxReservation = (
  hold: WithStoredReservationDetails<ReviewAccountHold>,
  now: Temporal.Instant
): ReviewSandboxReservation => ({
  orderId: hold.id,
  details: hold.reservationDetails,
  startsAt: hold.startsAt,
  endsAt: hold.endsAt,
  seats: hold.seats,
  total: getHoldTotal(hold),
  state: getHoldState(hold, now),
});

const getHoldState = (
  hold: Pick<ReviewAccountHold, "cancelledAt" | "expiresAt">,
  now: Temporal.Instant
): ReviewSandboxReservation["state"] => {
  if (hold.cancelledAt) return "cancelled";
  return Temporal.Instant.compare(hold.expiresAt, now) <= 0
    ? "expired"
    : "open";
};
