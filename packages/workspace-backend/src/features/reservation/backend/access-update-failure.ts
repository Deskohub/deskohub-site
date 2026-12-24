import { and, eq, exists, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import {
  reservationAccessGrants,
  workspaceReservations,
} from "../../../db/schema";

/**
 * Fulfillment and delivery normally finish within seconds. After this long
 * they may have stalled, or the email may never arrive, so nobody is told to
 * just wait for them any more.
 */
export const fulfillmentGracePeriod = { minutes: 10 } as const;

/** Workspace asked for a door code and got none, or can't tell. */
const newDoorCodeRefused = exists(
  new QueryBuilder()
    .select({ id: reservationAccessGrants.id })
    .from(reservationAccessGrants)
    .where(
      and(
        eq(
          reservationAccessGrants.workspaceReservationId,
          workspaceReservations.id
        ),
        inArray(reservationAccessGrants.state, ["failed", "uncertain"])
      )
    )
);

/**
 * Whether a finished booking's new access details are not getting through:
 * their send failed, their door code was refused, or they are still not
 * delivered a grace period after the booking moved. This one condition
 * decides both the customer's warning and the staff attention state
 * (`AccessUpdate`), so the surfaces can't disagree.
 */
export const accessUpdateFailedCondition =
  and(
    isNotNull(workspaceReservations.fulfilledAt),
    eq(workspaceReservations.reservationState, "confirmed"),
    ne(workspaceReservations.fulfillmentState, "fulfilled"),
    or(
      eq(workspaceReservations.fulfillmentState, "failed"),
      newDoorCodeRefused,
      sql`coalesce(${workspaceReservations.accessDeliveryRefreshAt}, ${workspaceReservations.fulfilledAt}) <= now() - make_interval(mins => ${sql.raw(String(fulfillmentGracePeriod.minutes))})`
    )
  ) ?? sql`false`;
