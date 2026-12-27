import { and, eq, exists, or, type SQL, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import {
  contractWithdrawals,
  passEntryClaims,
  workspaceReservations,
} from "../../../db/schema";
import { isEntryPackClaimCancelledByWithdrawal } from "../../passes/backend/entry-pack-redemption";

/**
 * Whether the reservation's customer withdrew from it, or from the Entry pack
 * that pays for it with an entry the withdrawal takes back. True from the
 * moment the withdrawal is recorded, while the reservation can still read
 * `confirmed` because its cancellation is waiting or being retried. Customers
 * are shown such a booking as cancelled; staff also see the unfinished work.
 *
 * An Unlimited pass's days aren't customer bookings: its access ends at the
 * cutoff its withdrawal records.
 */
export const isWithdrawnReservation: SQL =
  or(
    exists(
      new QueryBuilder()
        .select({ id: contractWithdrawals.id })
        .from(contractWithdrawals)
        .where(
          and(
            eq(contractWithdrawals.contractKind, "reservation"),
            eq(contractWithdrawals.contractId, workspaceReservations.id)
          )
        )
    ),
    exists(
      new QueryBuilder()
        .select({ id: contractWithdrawals.id })
        .from(passEntryClaims)
        .innerJoin(
          contractWithdrawals,
          and(
            eq(contractWithdrawals.contractKind, "entry-pack"),
            eq(contractWithdrawals.contractId, passEntryClaims.passId)
          )
        )
        .where(
          and(
            eq(passEntryClaims.reservationId, workspaceReservations.id),
            isEntryPackClaimCancelledByWithdrawal({
              passId: contractWithdrawals.contractId,
              submittedOn: sql`(${contractWithdrawals.submittedAt} at time zone 'Europe/Prague')::date`,
            })
          )
        )
    )
  ) ?? sql`false`;
