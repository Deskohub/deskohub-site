import { createHash } from "node:crypto";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { CustomerAgentClientId } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import type { CheckoutSessionId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { PreparedOfficeCheckout } from "@deskohub/workspace-domain/features/checkout/prepared-office-checkout";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getMeetingRoomOccupiedInterval } from "@deskohub/workspace-domain/features/reservation/meeting-room-early-setup";
import type { NormalizedReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { getOfficeReservationIntervalInput } from "@deskohub/workspace-domain/features/reservation/office-reservation";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getStoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/stored-reservation-details";
import { getReviewPaymentDisabledPath } from "@deskohub/workspace-domain/features/review-accounts/routes";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  currentInstant,
  plainDateStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, Option } from "effect";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../db/database.service";
import { toStoredInstant } from "../../../db/instant";
import { type ReviewAccountHold, reviewAccountHolds } from "../../../db/schema";
import { payStateDefaultTtlMilliseconds } from "../../checkout/backend/checkout/pay-state";
import {
  encode,
  projectDetails,
} from "../../reservation/backend/stored-reservation-details";

export type ReviewSandboxHoldRequest = {
  readonly accountId: CustomerAccountId;
  readonly locale: Locale;
  /**
   * The checkout session a new selection supersedes the open hold in; an
   * agent's is one per account and agent client.
   */
  readonly checkoutSessionId: CheckoutSessionId;
  /**
   * Names the booking request: the agent's selection key, or the site
   * form's checkout attempt.
   */
  readonly selection: string;
  readonly agentClientId?: CustomerAgentClientId;
  readonly reservation: NormalizedReservationOrder;
  /** The price the booking was advertised at, which the sandbox keeps. */
  readonly total: Money;
  readonly bookedAt: Temporal.Instant;
};

/**
 * A prepared sandbox hold in the shape of a prepared Pay page, whose link
 * opens the payment-disabled page instead. `reviewSandbox` tells the booking
 * operation the hold is simulated.
 */
export type ReviewSandboxHoldResult = {
  readonly status: "ready";
  readonly orderId: WorkspaceReservationId;
  readonly redirectUrl: string;
  readonly expiresAt: string;
  readonly preparedOffice?: PreparedOfficeCheckout;
  readonly reviewSandbox: true;
};

export type ReviewSandboxError = EffectDrizzleQueryError | SqlError.SqlError;

export class ReviewSandboxHolds extends Context.Service<
  ReviewSandboxHolds,
  {
    readonly prepareHold: (
      request: ReviewSandboxHoldRequest
    ) => Effect.Effect<ReviewSandboxHoldResult, ReviewSandboxError>;
  }
>()("@deskohub-workspace/review-accounts/ReviewSandboxHolds") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const findOpenHold = (input: {
        readonly accountId: CustomerAccountId;
        readonly checkoutSessionKey: string;
        readonly selectionKey: string;
        readonly now: Temporal.Instant;
      }) =>
        db
          .select()
          .from(reviewAccountHolds)
          .where(
            and(
              eq(reviewAccountHolds.accountId, input.accountId),
              eq(
                reviewAccountHolds.checkoutSessionKey,
                input.checkoutSessionKey
              ),
              eq(reviewAccountHolds.selectionKey, input.selectionKey),
              isNull(reviewAccountHolds.cancelledAt),
              gt(reviewAccountHolds.expiresAt, input.now)
            )
          )
          .limit(1)
          .pipe(Effect.map((rows) => Option.fromNullishOr(rows[0])));

      const replaceOpenHold = (input: {
        readonly request: ReviewSandboxHoldRequest;
        readonly checkoutSessionKey: string;
        readonly selectionKey: string;
        readonly now: Temporal.Instant;
      }) =>
        transaction(
          Effect.gen(function* () {
            yield* db
              .update(reviewAccountHolds)
              .set({ cancelledAt: input.now })
              .where(
                and(
                  eq(reviewAccountHolds.accountId, input.request.accountId),
                  eq(
                    reviewAccountHolds.checkoutSessionKey,
                    input.checkoutSessionKey
                  ),
                  isNull(reviewAccountHolds.cancelledAt),
                  gt(reviewAccountHolds.expiresAt, input.now)
                )
              );
            const bookedAt = toStoredInstant(input.request.bookedAt);
            const selection = getSandboxSelection(input.request.reservation);
            const [hold] = yield* db
              .insert(reviewAccountHolds)
              .values({
                accountId: input.request.accountId,
                agentClientId: input.request.agentClientId ?? null,
                checkoutSessionKey: input.checkoutSessionKey,
                selectionKey: input.selectionKey,
                ...selection,
                reservationDetails: yield* encode(selection.reservationDetails),
                totalValue: input.request.total.value,
                totalExponent: input.request.total.exponent,
                currency: input.request.total.currency,
                bookedAt,
                expiresAt: bookedAt.add({
                  milliseconds: payStateDefaultTtlMilliseconds,
                }),
              })
              .returning();
            return yield* Option.match(Option.fromNullishOr(hold), {
              onNone: () =>
                Effect.die("Review sandbox hold insert returned no row"),
              onSome: Effect.succeed,
            });
          })
        );

      const prepareHold = Effect.fn("ReviewSandbox.prepareHold")(function* (
        request: ReviewSandboxHoldRequest
      ) {
        const now = yield* currentInstant;
        const keys = {
          checkoutSessionKey: digest("session", request.checkoutSessionId),
          selectionKey: digest(
            "selection",
            request.selection,
            JSON.stringify(getSandboxSelection(request.reservation))
          ),
        };
        const open = yield* findOpenHold({
          accountId: request.accountId,
          ...keys,
          now,
        });
        const hold = yield* Option.match(open, {
          onNone: () => replaceOpenHold({ request, ...keys, now }),
          onSome: Effect.succeed,
        });
        const details = projectDetails(hold.reservationDetails);
        const preparedOffice =
          Option.isSome(details) && details.value.kind === "office"
            ? {
                startsOn: plainDateStringSchema.make(
                  getWorkspaceDate(hold.startsAt).toString()
                ),
                endsOn: plainDateStringSchema.make(
                  getWorkspaceDate(hold.endsAt).subtract({ days: 1 }).toString()
                ),
                seats: hold.seats,
                total: getHoldTotal(hold),
              }
            : undefined;
        return {
          status: "ready",
          orderId: hold.id,
          redirectUrl: getReviewPaymentDisabledPath(request.locale, hold.id),
          expiresAt: temporalInstantToIsoString(hold.expiresAt),
          reviewSandbox: true,
          ...(preparedOffice && { preparedOffice }),
        } satisfies ReviewSandboxHoldResult;
      });

      return { prepareHold };
    })
  );
}

const digest = (kind: string, ...parts: readonly string[]) =>
  createHash("sha256")
    .update([`deskohub-workspace/review-sandbox-${kind}`, ...parts].join("\0"))
    .digest("base64url");

/**
 * What a hold stores of a booking: the product, seats, and the interval it
 * occupies, which includes a meeting room's early setup as in Dotypos.
 */
const getSandboxSelection = (reservation: NormalizedReservationOrder) => {
  const { interval, seats } = Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (cowork) => ({
        interval: getCoworkReservationInterval(
          cowork.entryTier,
          cowork.date,
          "stay" in cowork ? cowork.stay : undefined
        ),
        seats: 1,
      }),
      "meeting-room": (meetingRoom) => ({
        interval: getMeetingRoomOccupiedInterval(meetingRoom),
        seats: 1,
      }),
      office: (office) => ({
        interval: getOfficeReservationIntervalInput(office),
        seats: office.seats,
      }),
      table: ({ startsAt, endsAt, seats }) => ({
        interval: { startsAt, endsAt },
        seats,
      }),
    })
  );
  return {
    reservationDetails: getStoredWorkspaceReservationDetails(reservation),
    startsAt: Temporal.Instant.from(interval.startsAt),
    endsAt: Temporal.Instant.from(interval.endsAt),
    seats,
  };
};

export const getHoldTotal = (hold: ReviewAccountHold): Money => ({
  value: hold.totalValue,
  exponent: hold.totalExponent,
  currency: hold.currency,
});
