import {
  type DotyposReservation,
  type DotyposReservationId,
  type DotyposReservationStatus,
  DotyposService,
  type DotyposWriteFailure,
} from "@deskohub/dotypos";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Effect, Layer, Predicate } from "effect";
import {
  type entryPackAttachCancellationFailureCode,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";

/**
 * The `failure_code` a reservation keeps when its Dotypos hold wasn't
 * released. Stored values: the administration refund-attention queue reads
 * them, so never rename one.
 */
type DotyposHoldReleaseFailureCode =
  | "dotypos_cancel_failed"
  | "checkout_supersession_cancel_failed"
  | typeof entryPackAttachCancellationFailureCode;

/**
 * What a release requires of the live Dotypos status before it cancels:
 *
 * - `require_new`: read it, cancel only `NEW`, take `CANCELLED` as already
 *   released, and refuse any other status. The cancel is conditional on the
 *   booking that was read, so one staff confirm or change meanwhile is kept.
 *   Hold cleanup and session supersession.
 * - `unchecked`: cancel without reading it. Late payment read `NEW` itself
 *   before claiming.
 */
type DotyposHoldLiveStatusRule = "require_new" | "unchecked";

/** A release that left the hold in Dotypos because of its live status. */
interface DotyposHoldRefusal {
  readonly refused: DotyposReservationStatus;
}

type DotyposHoldReleaseOutcome =
  | "cancelled"
  | "already_cancelled"
  | DotyposHoldRefusal;

interface IDotyposHoldRelease {
  /**
   * Releases the Dotypos hold of a reservation the caller has claimed for
   * cancellation. A hold it leaves in Dotypos (a failed status read, a refused
   * status, or a failed cancellation) first moves the reservation to
   * `cancellation_failed` with `failureCode`. The claim and the local
   * cancellation stay with the caller.
   */
  readonly release: (input: {
    readonly reservationId: WorkspaceReservationId;
    /** The caller's claim stamp, which the failure marker requires. */
    readonly claimedAt: Temporal.Instant;
    readonly dotyposReservationId: DotyposReservationId;
    readonly liveStatus: DotyposHoldLiveStatusRule;
    readonly failureCode: DotyposHoldReleaseFailureCode;
    readonly retryFailureCode?: DotyposHoldReleaseFailureCode;
  }) => Effect.Effect<DotyposHoldReleaseOutcome, DotyposWriteFailure>;
}

export class DotyposHoldRelease extends Context.Service<
  DotyposHoldRelease,
  IDotyposHoldRelease
>()("DotyposHoldRelease") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const dotypos = yield* DotyposService;

      // A failed marker is logged and dropped: the caller keeps the Dotypos
      // outcome, and the claim stays `cancelling` for a later run.
      const markReleaseFailed = (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly claimedAt: Temporal.Instant;
        readonly failureCode: DotyposHoldReleaseFailureCode;
      }) =>
        reservations
          .markCancellationFailed({
            id: input.reservationId,
            claimedAt: input.claimedAt,
            failureCode: input.failureCode,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logError(
                "Reservation cancellation failure marker failed",
                {
                  orderId: input.reservationId,
                  failureCode: input.failureCode,
                  cause,
                }
              )
            ),
            Effect.ignore
          );

      // Cancels exactly the booking that was read. Any change since then fails
      // the write as a version conflict.
      const cancelAsRead = (record: DotyposReservation) => {
        const { _customerId: customerId, _tableId: tableId, note } = record;
        const expectedNoteLine = note
          ?.split("\n")
          .find((line) => line.trim().length > 0);
        // Workspace writes all three, so staff cleared one: theirs to settle.
        if (!customerId || !tableId || !expectedNoteLine) {
          return Effect.succeed({
            refused: record.status,
          } satisfies DotyposHoldRefusal);
        }
        return dotypos
          .setReservationStatusIfMatches({
            reservationId: record.id,
            expectedBooking: {
              customerId,
              tableId,
              seats: Number(record.seats),
              startDate: new Date(record.startDate),
              endDate: new Date(record.endDate),
            },
            expectedNoteLine,
            expectedCurrentStatus: "NEW",
            status: "CANCELLED",
          })
          .pipe(Effect.as("cancelled" as const));
      };

      const releaseIfNew = Effect.fnUntraced(function* (
        id: DotyposReservationId
      ) {
        const record = yield* dotypos.getReservationWithoutCustomer(id);
        if (record.status === "CANCELLED") return "already_cancelled" as const;
        if (record.status !== "NEW") {
          return { refused: record.status } satisfies DotyposHoldRefusal;
        }
        return yield* cancelAsRead(record);
      });

      const releaseUnderRule = Effect.fnUntraced(function* (input: {
        readonly dotyposReservationId: DotyposReservationId;
        readonly liveStatus: DotyposHoldLiveStatusRule;
      }) {
        if (input.liveStatus === "require_new") {
          const release = releaseIfNew(input.dotyposReservationId);
          // A booking that changed under the cancel is read once more; one
          // that keeps changing is being worked on, so it stays.
          return yield* release.pipe(
            Effect.catchTag("DotyposVersionConflict", () => release),
            Effect.catchTag("DotyposVersionConflict", () =>
              dotypos
                .getReservationStatus(input.dotyposReservationId)
                .pipe(
                  Effect.map((status) =>
                    status === "CANCELLED"
                      ? ("already_cancelled" as const)
                      : ({ refused: status } satisfies DotyposHoldRefusal)
                  )
                )
            )
          );
        }
        yield* dotypos.cancelReservation(input.dotyposReservationId);
        return "cancelled" as const;
      });

      return DotyposHoldRelease.of({
        release: Effect.fn("dotyposHoldRelease.release")(function* (input) {
          const outcome = yield* releaseUnderRule(input).pipe(
            Effect.tapError((cause) => {
              const transient =
                cause._tag === "DotyposUnavailable" ||
                cause._tag === "DotyposUncertain";
              return markReleaseFailed({
                ...input,
                failureCode: transient
                  ? (input.retryFailureCode ?? input.failureCode)
                  : input.failureCode,
              });
            })
          );
          if (!Predicate.isString(outcome)) {
            yield* markReleaseFailed(input);
          }
          return outcome;
        }),
      });
    })
  );
}
