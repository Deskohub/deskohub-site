import { and, eq, isNotNull } from "drizzle-orm";
import { Effect } from "effect";
import {
  contractWithdrawals,
  reservationAccessGrants,
  workspaceReservations,
} from "@/db/schema";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { WorkspaceE2EError } from "../errors";
import { E2EDatabase } from "../integrations/database.service";
import { runDatabaseOperation } from "../integrations/database-operation";
import { pollUntil } from "../polling";
import {
  workspaceE2EPollInitialIntervalMs,
  workspaceE2EPollIntervalMs,
  workspaceE2ETimeouts,
} from "../timeouts";
import {
  type WorkspaceE2EReservationHistoryFixture,
  withWorkspaceE2EReservationHistoryFixture,
} from "./reservation-history-fixture";

const withdrawalOf = (reservationId: WorkspaceReservationId) =>
  and(
    eq(contractWithdrawals.contractKind, "reservation"),
    eq(contractWithdrawals.contractId, reservationId)
  );

/**
 * The paid and delivered history reservation, as a contract its author can
 * withdraw from: the reservation names the attempt that paid for it. It has no
 * door access, which the history fixture leaves in a state no provider knows.
 * The payment is a zero-total one, as a full promotion leaves it, so nothing
 * here asks Nexi for a payment or a refund.
 *
 * The withdrawal the customer records in between is deleted with the
 * reservation.
 */
export const withWorkspaceE2EWithdrawableReservation = <A, E, R>(
  input: Parameters<typeof withWorkspaceE2EReservationHistoryFixture>[0],
  use: (
    fixture: WorkspaceE2EReservationHistoryFixture
  ) => Effect.Effect<A, E, R>,
  dependencies?: Parameters<typeof withWorkspaceE2EReservationHistoryFixture>[2]
): Effect.Effect<A, E | WorkspaceE2EError, E2EDatabase | R> =>
  withWorkspaceE2EReservationHistoryFixture(
    input,
    (fixture) =>
      Effect.acquireUseRelease(
        makeWithdrawable(fixture),
        () => use(fixture),
        () => deleteRecordedWithdrawal(fixture.reservationId)
      ),
    dependencies
  );

const makeWithdrawable = Effect.fn("makeWithdrawable")(function* ({
  accessGrantId,
  paymentAttemptId,
  reservationId,
}: WorkspaceE2EReservationHistoryFixture) {
  const { db } = yield* E2EDatabase;
  yield* runDatabaseOperation(
    "delete account withdrawal access grant",
    db
      .delete(reservationAccessGrants)
      .where(eq(reservationAccessGrants.id, accessGrantId))
  );
  yield* runDatabaseOperation(
    "seed account withdrawal paid attempt",
    db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: paymentAttemptId })
      .where(eq(workspaceReservations.id, reservationId))
  );
});

const deleteRecordedWithdrawal = Effect.fn("deleteRecordedWithdrawal")(
  function* (reservationId: WorkspaceReservationId) {
    const { db } = yield* E2EDatabase;
    yield* runDatabaseOperation(
      "delete account withdrawal",
      db.delete(contractWithdrawals).where(withdrawalOf(reservationId))
    );
  }
);

/**
 * Waits until the recorded withdrawal is settled: the receipt and the staff
 * notice are sent and the booking is cancelled. The fixture's rows then have
 * no more work that would run while they are deleted.
 */
export const waitForSettledWithdrawal = Effect.fn("waitForSettledWithdrawal")(
  function* (
    reservationId: WorkspaceReservationId,
    timeoutMs: number = workspaceE2ETimeouts.providerTransition
  ) {
    const { db } = yield* E2EDatabase;
    yield* pollUntil(
      runDatabaseOperation(
        "read settled account withdrawal",
        db
          .select({ id: contractWithdrawals.id })
          .from(contractWithdrawals)
          .where(
            and(
              withdrawalOf(reservationId),
              isNotNull(contractWithdrawals.settledAt)
            )
          )
      ).pipe(Effect.map(([withdrawal]) => withdrawal)),
      {
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: "settled account withdrawal",
        timeoutMs,
      }
    );
  }
);
