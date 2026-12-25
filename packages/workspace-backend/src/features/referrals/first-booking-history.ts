import {
  and,
  eq,
  exists,
  gt,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { orders } from "../../db/schema/orders";
import { passEntryClaims } from "../../db/schema/pass-entry-claims";
import { paymentAttempts } from "../../db/schema/payment-attempts";
import { workspaceReservations } from "../../db/schema/workspace-reservations";
import {
  isWithdrawnInFull,
  passContractKinds,
} from "../withdrawal/backend/withdrawn-contracts";

const isCancelled = eq(workspaceReservations.reservationState, "cancelled");

/** An entry of a pack its buyer withdrew from in full paid for the booking. */
const usedWithdrawnPackEntry = exists(
  new QueryBuilder()
    .select({ id: passEntryClaims.reservationId })
    .from(passEntryClaims)
    .where(
      and(
        eq(passEntryClaims.reservationId, workspaceReservations.id),
        isWithdrawnInFull(["entry-pack"], passEntryClaims.passId)
      )
    )
);

/** The booking itself took money, such as for an add-on. */
const tookMoney = exists(
  new QueryBuilder()
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.workspaceReservationId, workspaceReservations.id),
        eq(paymentAttempts.state, "paid"),
        gt(paymentAttempts.amountValue, 0)
      )
    )
);

/**
 * Whether a customer's reservation is a paid booking that ends their
 * first-booking referral eligibility. A paid booking the customer withdrew
 * from in full, once cancelled, gives the eligibility back: the service never
 * started, so it was never their first visit. So does a booking paid with an
 * entry of a pack withdrawn from in full, unless money the booking took itself
 * stays paid because the withdrawal didn't cancel it.
 */
export const isPaidBooking: SQL = sql`(${and(
  isNull(workspaceReservations.passId),
  eq(workspaceReservations.paymentState, "paid"),
  not(
    sql`(${or(
      and(
        isCancelled,
        isWithdrawnInFull(["reservation"], workspaceReservations.id)
      ),
      and(
        usedWithdrawnPackEntry,
        or(
          and(
            isCancelled,
            eq(workspaceReservations.cancellationCause, "customer_withdrawal")
          ),
          not(tookMoney)
        )
      )
    )})`
  )
)})`;

/**
 * Whether an order is a paid pass that ends its buyer's first-booking
 * referral eligibility, until they withdraw from it in full.
 */
export const isPaidPass: SQL = sql`(${and(
  eq(orders.kind, "pass-purchase"),
  eq(orders.paymentState, "paid"),
  not(isWithdrawnInFull(passContractKinds, orders.id))
)})`;
