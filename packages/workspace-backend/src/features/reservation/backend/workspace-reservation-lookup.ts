import type { CheckoutSessionKey } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { withCoworkProductFields } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { and, desc, eq, gt, inArray, isNull, not, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import { retryDatabaseRead } from "../../../db/retry-database-read";
import {
  latePaymentRecoveries,
  reservationAccessGrants,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import {
  decodeRow,
  type WithStoredReservationDetails,
} from "./stored-reservation-details";
import { isWithdrawnReservation } from "./withdrawn-reservation";

const withReservationKindFields = (
  reservation: WithStoredReservationDetails<WorkspaceReservationRow>
) => {
  const reservationWithCoworkFields = withCoworkProductFields(reservation);

  // Compose field enrichments for additional reservation kinds here.
  return reservationWithCoworkFields;
};

export type WorkspaceReservation = ReturnType<typeof withReservationKindFields>;

export const decodeOptionalWorkspaceReservation = (
  reservation: WorkspaceReservationRow | undefined
) =>
  reservation ? decodeWorkspaceReservation(reservation) : Effect.succeed(null);

export const decodeWorkspaceReservation = (
  reservation: WorkspaceReservationRow
) => decodeRow(reservation).pipe(Effect.map(withReservationKindFields));

/** Whether money arrived on the reservation after its payment had ended. */
export const hasLatePayment = Effect.fn("workspaceReservations.hasLatePayment")(
  function* (db: WorkspaceDatabaseClient, id: WorkspaceReservationId) {
    const rows = yield* db
      .select({ id: latePaymentRecoveries.workspaceReservationId })
      .from(latePaymentRecoveries)
      .where(eq(latePaymentRecoveries.workspaceReservationId, id))
      .limit(1);
    return rows.length > 0;
  },
  retryDatabaseRead
);

export const findWorkspaceReservationByIdWithDatabase = Effect.fn(
  "workspaceReservations.findById"
)(
  function* (id: WorkspaceReservationId, db: WorkspaceDatabaseClient) {
    const [reservation] = yield* db
      .select()
      .from(workspaceReservations)
      .where(
        and(
          eq(workspaceReservations.id, id),
          isNull(workspaceReservations.passId)
        )
      )
      .limit(1);
    return yield* decodeOptionalWorkspaceReservation(reservation);
  },
  (effect, reservationId) => effect.pipe(Effect.annotateLogs({ reservationId }))
);

/**
 * Whether a reservation is paid, confirmed, not withdrawn and not over yet.
 * Its access grant holds the end, which follows a booking moved in Dotypos.
 */
export const isWorkspaceBookingRunningWithDatabase = Effect.fn(
  "workspaceReservations.isBookingRunning"
)(function* (id: WorkspaceReservationId, db: WorkspaceDatabaseClient) {
  const running = yield* db
    .select({ id: workspaceReservations.id })
    .from(reservationAccessGrants)
    .innerJoin(
      workspaceReservations,
      eq(
        workspaceReservations.id,
        reservationAccessGrants.workspaceReservationId
      )
    )
    .where(
      and(
        eq(workspaceReservations.id, id),
        eq(workspaceReservations.paymentState, "paid"),
        eq(workspaceReservations.reservationState, "confirmed"),
        gt(reservationAccessGrants.accessEndsAt, Temporal.Now.instant()),
        not(isWithdrawnReservation)
      )
    )
    .limit(1);
  return running.length > 0;
});

export const isWorkspaceBookingRunning = (id: WorkspaceReservationId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    isWorkspaceBookingRunningWithDatabase(id, db)
  );

/** Which of them their customer withdrew from (`isWithdrawnReservation`). */
export const findWithdrawnReservationsWithDatabase = Effect.fn(
  "workspaceReservations.findWithdrawn"
)(function* (
  ids: ReadonlyArray<WorkspaceReservationId>,
  db: WorkspaceDatabaseClient
) {
  if (ids.length === 0) return new Set<WorkspaceReservationId>();
  const withdrawn = yield* db
    .select({ id: workspaceReservations.id })
    .from(workspaceReservations)
    .where(
      and(inArray(workspaceReservations.id, [...ids]), isWithdrawnReservation)
    );
  return new Set(withdrawn.map(({ id }) => id));
});

/** Whether its customer withdrew from it (`isWithdrawnReservation`). */
export const isWorkspaceReservationWithdrawnWithDatabase = (
  id: WorkspaceReservationId,
  db: WorkspaceDatabaseClient
) =>
  findWithdrawnReservationsWithDatabase([id], db).pipe(
    Effect.map((withdrawn) => withdrawn.has(id))
  );

export const isWorkspaceReservationWithdrawn = (id: WorkspaceReservationId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    isWorkspaceReservationWithdrawnWithDatabase(id, db).pipe(retryDatabaseRead)
  );

export const findWorkspaceReservationById = (id: WorkspaceReservationId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    findWorkspaceReservationByIdWithDatabase(id, db)
  );

export const selectCurrentWorkspaceReservationBySessionKey = (
  db: WorkspaceDatabaseClient,
  checkoutSessionKey: CheckoutSessionKey
) =>
  db
    .select()
    .from(workspaceReservations)
    .where(
      and(
        eq(workspaceReservations.checkoutSessionKey, checkoutSessionKey),
        sql`${workspaceReservations.reservationState} <> 'cancelled'`
      )
    )
    .orderBy(desc(workspaceReservations.createdAt))
    .limit(1);
