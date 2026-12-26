import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { passPurchases, workspaceReservations } from "../../../db/schema";
import { hasPendingPassChange } from "./pass-administration-pending";
import { endedPassDayStates } from "./settle-unlimited-pass-days";

/** A day the member no longer has, whose booking isn't released yet. */
export const isPassDayReleaseDue = and(
  notInArray(workspaceReservations.reservationState, [...endedPassDayStates]),
  sql`(${passPurchases.accessEndsOn} is null or ${workspaceReservations.serviceDate} >= ${passPurchases.accessEndsOn}
    or ${workspaceReservations.reservationState} = 'cancelling')`
);

/** An ended Unlimited pass whose days the release job still has to release. */
export const isUnlimitedPassReleaseDue = (db: WorkspaceDatabaseClient) =>
  and(
    sql`not ${hasPendingPassChange(db, passPurchases.id)}`,
    or(
      eq(passPurchases.status, "void"),
      and(
        inArray(passPurchases.status, ["withdrawn", "cancelled"]),
        isNotNull(passPurchases.accessEndsOn)
      )
    ),
    exists(
      db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(
          and(
            eq(workspaceReservations.passId, passPurchases.id),
            isPassDayReleaseDue
          )
        )
    )
  );
