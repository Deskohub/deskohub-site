import {
  customerLifecycle,
  type DotyposCustomerId,
  DotyposService,
} from "@deskohub/dotypos";
import type { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import { formatReferrerDiscountPercentage } from "@deskohub/workspace-domain/features/referrals/referrer-discount";
import { and, asc, eq, gt, inArray, not, sql } from "drizzle-orm";
import { DateTime, Effect, Option } from "effect";
import {
  WorkspaceDatabase,
  workspaceStatementConcurrency,
} from "../../db/database.service";
import { discountApplications } from "../../db/schema/discount-applications";
import { orders } from "../../db/schema/orders";
import { paymentAttempts } from "../../db/schema/payment-attempts";
import {
  referralAttributions,
  referralInvitationClaims,
} from "../../db/schema/referrals";
import { workspaceReservations } from "../../db/schema/workspace-reservations";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import {
  isWithdrawnInFull,
  passContractKinds,
} from "../withdrawal/backend/withdrawn-contracts";
import type { ReferralAccountSummary, ReferralOutage } from "./contracts";
import {
  countEligibleReferralInvitees,
  hasPreviousPaidBooking,
  hasPriorConfirmedDotyposBooking,
  type ReferralHistoryEvidence,
} from "./eligibility";
import { isPaidBooking, isPaidPass } from "./first-booking-history";
import { listReferralBenefitIds } from "./referral-pricing";
import type { InvitationWindow } from "./referral-verdict";

const isReservationCancelled = (input: {
  readonly dotyposStatus: string;
  readonly reservationState?: string;
}) =>
  input.dotyposStatus === "CANCELLED" ||
  input.reservationState === "cancelled" ||
  input.reservationState === "hold_expired";

/** Expired Dotypos customers that share a customer's email. */
export type ExpiredCustomerHistory = {
  readonly customerIds: readonly DotyposCustomerId[];
  readonly hasPaidBooking: boolean;
};

/**
 * A customer's standing in the referral program: their bookings as referral
 * evidence, their invitees and their savings. These reads fan out across
 * Dotypos and the database, so they run outside every Workspace transaction.
 * Inside one, read history with `loadCustomerHistoryInTurn`.
 */
export const makeReferralStandingReads = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;

  const findLocalReservations = (dotyposCustomerId: DotyposCustomerId) =>
    db
      .select({
        dotyposReservationId: workspaceReservations.dotyposReservationId,
        reservationState: workspaceReservations.reservationState,
        paymentState: workspaceReservations.paymentState,
        isPaidBooking: sql<boolean>`${isPaidBooking}`.mapWith(Boolean),
        withdrawnInFull: sql<boolean>`${isWithdrawnInFull(
          ["reservation"],
          workspaceReservations.id
        )}`.mapWith(Boolean),
      })
      .from(workspaceReservations)
      .where(eq(workspaceReservations.dotyposCustomerId, dotyposCustomerId));

  const findPaidPass = (dotyposCustomerId: DotyposCustomerId) =>
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.dotyposCustomerId, dotyposCustomerId), isPaidPass))
      .limit(1);

  const listDotyposReservations = (dotyposCustomerId: DotyposCustomerId) =>
    dotypos.listReservations({
      customerId: dotyposCustomerId,
      order: "startDateDescending",
    });

  const summarizeCustomerHistory = (
    dotyposCustomerId: DotyposCustomerId,
    [localReservations, dotyposReservations, paidPasses]: readonly [
      Effect.Success<ReturnType<typeof findLocalReservations>>,
      Effect.Success<ReturnType<typeof listDotyposReservations>>,
      Effect.Success<ReturnType<typeof findPaidPass>>,
    ]
  ) => {
    const localById = new Map(
      localReservations.flatMap((reservation) =>
        reservation.dotyposReservationId
          ? [[reservation.dotyposReservationId, reservation] as const]
          : []
      )
    );
    const evidence: ReferralHistoryEvidence[] = dotyposReservations.map(
      (reservation) => {
        const local = reservation.id
          ? localById.get(reservation.id)
          : undefined;
        const localPaymentState = (() => {
          if (!local) return null;
          if (local.paymentState === "paid") return "paid";
          return "unpaid";
        })();
        return {
          dotyposCustomerId,
          localPaymentState,
          dotyposStatus: reservation.status,
          // A withdrawal owing the whole payment back ends the visit's
          // referral credit as soon as it is recorded, before its
          // cancellation is done.
          cancelled:
            isReservationCancelled({
              dotyposStatus: reservation.status,
              reservationState: local?.reservationState,
            }) || local?.withdrawnInFull === true,
          // The Dotypos contract only returns readable ends, so an
          // unreadable one is a defect.
          endsAt: Option.getOrThrowWith(
            decodeBookedReservation(reservation).end,
            () => new Error("Dotypos reservation end is unreadable.")
          ),
        };
      }
    );
    const hasLocalPaidBooking =
      paidPasses.length > 0 ||
      localReservations.some((reservation) => reservation.isPaidBooking);
    return {
      evidence,
      hasPreviousPaidBooking: hasPreviousPaidBooking({
        hasLocalPaidBooking,
        hasPriorConfirmedDotyposBooking:
          hasPriorConfirmedDotyposBooking(evidence),
      }),
    };
  };

  const loadCustomerHistory = Effect.fn("ReferralStanding.loadCustomerHistory")(
    (dotyposCustomerId: DotyposCustomerId) =>
      Effect.flatMap(workspaceStatementConcurrency, (concurrency) =>
        Effect.all(
          [
            findLocalReservations(dotyposCustomerId),
            listDotyposReservations(dotyposCustomerId),
            findPaidPass(dotyposCustomerId),
          ],
          { concurrency }
        )
      ).pipe(
        Effect.map((reads) =>
          summarizeCustomerHistory(dotyposCustomerId, reads)
        )
      )
  );

  /**
   * The same reads one at a time, for a Workspace transaction: a failed
   * Dotypos call can then never interrupt an in-flight query and break the
   * transaction's rollback.
   */
  const loadCustomerHistoryInTurn = Effect.fn(
    "ReferralStanding.loadCustomerHistoryInTurn"
  )((dotyposCustomerId: DotyposCustomerId) =>
    Effect.all([
      findLocalReservations(dotyposCustomerId),
      listDotyposReservations(dotyposCustomerId),
      findPaidPass(dotyposCustomerId),
    ]).pipe(
      Effect.map((reads) => summarizeCustomerHistory(dotyposCustomerId, reads))
    )
  );

  /**
   * The expired Dotypos customers with this customer's email, and whether one
   * of them paid for a booking. A returning person whose record expired gets a
   * new customer, which must not make them a first-time one.
   */
  const findExpiredCustomerHistory = Effect.fn(
    "ReferralStanding.findExpiredCustomerHistory"
  )(function* (dotyposCustomerId: DotyposCustomerId) {
    const none: ExpiredCustomerHistory = {
      customerIds: [],
      hasPaidBooking: false,
    };
    const customer = Option.getOrUndefined(
      yield* dotypos.getCustomer(dotyposCustomerId)
    );
    if (!customer?.email) return none;
    const { matches } = yield* dotypos.findCustomer(
      { firstName: "", email: customer.email },
      { lookupFields: ["email"] }
    );
    const now = yield* DateTime.nowAsDate;
    const customerIds = matches
      .filter(
        (match) =>
          match.id !== dotyposCustomerId &&
          customerLifecycle(match, now) === "expired"
      )
      .map(({ id }) => id);
    for (const customerId of customerIds) {
      const history = yield* loadCustomerHistoryInTurn(customerId);
      if (history.hasPreviousPaidBooking) {
        return { customerIds, hasPaidBooking: true };
      }
    }
    return { ...none, customerIds };
  });

  /**
   * `findExpiredCustomerHistory` read before a transaction, brought up to date
   * inside it without Dotypos: an order that was already open under one of the
   * expired customers may have been paid meanwhile.
   */
  const hasPaidBookingSince = Effect.fn("ReferralStanding.hasPaidBookingSince")(
    function* (history: ExpiredCustomerHistory) {
      if (history.hasPaidBooking) return true;
      for (const customerId of history.customerIds) {
        const reservations = yield* findLocalReservations(customerId);
        if (reservations.some((reservation) => reservation.isPaidBooking)) {
          return true;
        }
        if ((yield* findPaidPass(customerId)).length > 0) return true;
      }
      return false;
    }
  );

  const findInvitees = Effect.fn("ReferralStanding.findInvitees")(
    (referrerDotyposCustomerId: DotyposCustomerId) =>
      db
        .select({
          invitedDotyposCustomerId:
            referralAttributions.invitedDotyposCustomerId,
        })
        .from(referralAttributions)
        .where(
          eq(
            referralAttributions.referrerDotyposCustomerId,
            referrerDotyposCustomerId
          )
        )
        .pipe(
          Effect.map((rows) =>
            rows.map(({ invitedDotyposCustomerId }) => invitedDotyposCustomerId)
          )
        )
  );

  const countEligibleInvitees = Effect.fn(
    "ReferralStanding.countEligibleInvitees"
  )((invitees: readonly DotyposCustomerId[]) =>
    Effect.forEach(invitees, (invitee) => loadCustomerHistory(invitee), {
      concurrency: 4,
    }).pipe(
      Effect.map((histories) =>
        countEligibleReferralInvitees({
          now: Temporal.Now.instant(),
          referrals: histories.flatMap(({ evidence }) => evidence),
        })
      )
    )
  );

  const eligibleInviteeCount = Effect.fn(
    "ReferralStanding.eligibleInviteeCount"
  )((referrerDotyposCustomerId: DotyposCustomerId) =>
    findInvitees(referrerDotyposCustomerId).pipe(
      Effect.flatMap(countEligibleInvitees)
    )
  );

  /**
   * Sums both referral benefits (the first-booking invitation and the
   * referrer discount) on the customer's own successfully paid bookings and
   * passes, except those they withdrew from in full.
   * A refunded payment keeps only the unrefunded share of each discount,
   * rounded to the minor unit; a payment marked for refund keeps none.
   */
  const findSavings = Effect.fn("ReferralStanding.findSavings")(
    (dotyposCustomerId: DotyposCustomerId) => {
      const saved = sql<number>`coalesce(sum(case
        when ${paymentAttempts.refundState} = 'refunded'
          then round(
            ${discountApplications.appliedAmountValue}::numeric
              * greatest(${paymentAttempts.amountValue} - ${paymentAttempts.refundedAmountValue}, 0)
              / ${paymentAttempts.amountValue}
          )
        else ${discountApplications.appliedAmountValue}
      end), 0)::integer`;
      return db
        .select({
          currency: discountApplications.appliedAmountCurrency,
          exponent: discountApplications.appliedAmountExponent,
          value: saved,
        })
        .from(discountApplications)
        .innerJoin(
          paymentAttempts,
          eq(paymentAttempts.id, discountApplications.paymentAttemptId)
        )
        .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
        .where(
          and(
            eq(orders.dotyposCustomerId, dotyposCustomerId),
            not(
              isWithdrawnInFull(
                ["reservation", ...passContractKinds],
                orders.id
              )
            ),
            inArray(
              discountApplications.publicDiscountId,
              listReferralBenefitIds(dotyposCustomerId)
            ),
            eq(paymentAttempts.state, "paid"),
            inArray(paymentAttempts.refundState, ["not_required", "refunded"])
          )
        )
        .groupBy(
          discountApplications.appliedAmountCurrency,
          discountApplications.appliedAmountExponent
        )
        .having(gt(saved, 0))
        .orderBy(asc(discountApplications.appliedAmountCurrency));
    }
  );

  /**
   * `closed` once the customer has a prior paid booking, also under an expired
   * Dotypos customer with the same email, `held` while an
   * active invitation claim holds the invitation for a payment, otherwise
   * `open`. A checkout counts only claims, because its own booking may be the
   * one whose payment is pending.
   */
  const findInvitationWindow = Effect.fn(
    "ReferralStanding.findInvitationWindow"
  )((dotyposCustomerId: DotyposCustomerId) =>
    Effect.flatMap(workspaceStatementConcurrency, (concurrency) =>
      Effect.all(
        [
          loadCustomerHistory(dotyposCustomerId),
          db
            .select({ state: referralInvitationClaims.state })
            .from(referralInvitationClaims)
            .where(
              and(
                eq(
                  referralInvitationClaims.invitedDotyposCustomerId,
                  dotyposCustomerId
                ),
                inArray(referralInvitationClaims.state, [
                  "reserved",
                  "redeemed",
                ])
              )
            )
            .limit(1),
        ],
        { concurrency }
      )
    ).pipe(
      Effect.flatMap(
        ([history, activeClaims]): Effect.Effect<
          InvitationWindow,
          ReferralOutage
        > => {
          if (history.hasPreviousPaidBooking) return Effect.succeed("closed");
          if (activeClaims.length > 0) return Effect.succeed("held");
          return Effect.map(
            findExpiredCustomerHistory(dotyposCustomerId),
            ({ hasPaidBooking }) => (hasPaidBooking ? "closed" : "open")
          );
        }
      )
    )
  );

  /**
   * The referrer's account summary, reading their invitees and savings while
   * `code` issues or finds their referral code.
   */
  const loadAccountSummary = <E, R>(input: {
    readonly referrerDotyposCustomerId: DotyposCustomerId;
    readonly code: Effect.Effect<ReferralCode, E, R>;
  }) =>
    Effect.flatMap(workspaceStatementConcurrency, (concurrency) =>
      Effect.all(
        [
          input.code,
          findInvitees(input.referrerDotyposCustomerId).pipe(
            Effect.flatMap((invitees) =>
              countEligibleInvitees(invitees).pipe(
                Effect.map((eligible) => ({
                  total: invitees.length,
                  eligible,
                }))
              )
            )
          ),
          findSavings(input.referrerDotyposCustomerId),
        ],
        { concurrency }
      )
    ).pipe(
      Effect.map(
        ([code, invitees, savings]): ReferralAccountSummary => ({
          code,
          inviteeCount: invitees.total,
          eligibleInviteeCount: invitees.eligible,
          discount: formatReferrerDiscountPercentage(invitees.eligible),
          savings,
        })
      )
    );

  return {
    loadCustomerHistoryInTurn,
    findExpiredCustomerHistory,
    hasPaidBookingSince,
    eligibleInviteeCount,
    findInvitationWindow,
    loadAccountSummary,
  };
});
