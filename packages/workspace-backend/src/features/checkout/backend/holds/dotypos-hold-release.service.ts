import {
  type DotyposReservation,
  type DotyposReservationId,
  type DotyposReservationStatus,
  DotyposService,
  type DotyposWriteFailure,
} from "@deskohub/dotypos";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Effect, Layer, Match, Predicate } from "effect";
import {
  explainedFailureColumns,
  holdOutcomeColumns,
} from "../../../reservation/backend/hold-outcome";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";

/** Why a reservation's Dotypos hold wasn't released, for people. */
type DotyposHoldReleaseFailureCode =
  | "dotypos_cancel_failed"
  | "checkout_supersession_cancel_failed";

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

/**
 * Whether Dotypos definitively refused this booking's cancellation, so
 * repeating the same release later would get the same answer. Temporary
 * failures, unclear answers, and auth errors that affect every booking stay
 * retryable.
 */
const isDefiniteRejection: (failure: DotyposWriteFailure) => boolean =
  Match.type<DotyposWriteFailure>().pipe(
    Match.tagsExhaustive({
      DotyposUnavailable: () => false,
      DotyposUncertain: () => false,
      DotyposRejected: ({ reason }) => {
        switch (reason) {
          case "invalid-request":
          case "not-found":
            return true;
          case "unauthorized":
          case "invalid-response":
          case "ambiguous-match":
            return false;
        }
      },
    })
  );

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
    /**
     * The hold's cancellation is still owed after a failure that may pass, so
     * cleanup tries it again.
     */
    readonly owesCancellation?: boolean;
    /**
     * Whether a `NEW` booking read under `require_new` is staff's to settle.
     * With it, a staff refusal or a definite Dotypos rejection is final: the
     * reservation is left for staff.
     */
    readonly isStaffs?: (booking: DotyposReservation) => boolean;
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
        readonly failure: Pick<
          Parameters<typeof reservations.markCancellationFailed>[0],
          "failureCode" | "holdOutcome"
        >;
      }) =>
        reservations
          .markCancellationFailed({
            id: input.reservationId,
            claimedAt: input.claimedAt,
            ...input.failure,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logError(
                "Reservation cancellation failure marker failed",
                {
                  orderId: input.reservationId,
                  failureCode: input.failure.failureCode,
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
            leaveForStaff: true,
          });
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
        id: DotyposReservationId,
        isStaffs?: (booking: DotyposReservation) => boolean
      ) {
        const record = yield* dotypos.getReservationWithoutCustomer(id);
        if (record.status === "CANCELLED") return "already_cancelled" as const;
        if (record.status !== "NEW" || isStaffs?.(record)) {
          return { refused: record.status, leaveForStaff: true };
        }
        return yield* cancelAsRead(record);
      });

      const releaseUnderRule = Effect.fnUntraced(function* (input: {
        readonly dotyposReservationId: DotyposReservationId;
        readonly liveStatus: DotyposHoldLiveStatusRule;
        readonly isStaffs?: (booking: DotyposReservation) => boolean;
      }) {
        if (input.liveStatus === "require_new") {
          const release = releaseIfNew(
            input.dotyposReservationId,
            input.isStaffs
          );
          // A booking that changed under the cancel is read once more; one
          // that keeps changing is being worked on, so it stays.
          return yield* release.pipe(
            Effect.catchTag("DotyposVersionConflict", () => release),
            Effect.catchTag("DotyposVersionConflict", () =>
              dotypos.getReservationStatus(input.dotyposReservationId).pipe(
                Effect.map((status) =>
                  status === "CANCELLED"
                    ? ("already_cancelled" as const)
                    : {
                        refused: status,
                        leaveForStaff: status !== "NEW",
                      }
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
          const failure = explainedFailureColumns(input.failureCode);
          const leftForStaff = {
            ...failure,
            holdOutcome: "left_for_staff" as const,
          };
          const outcome = yield* releaseUnderRule(input).pipe(
            Effect.tapError((cause) => {
              const transient =
                cause._tag === "DotyposUnavailable" ||
                cause._tag === "DotyposUncertain";
              let errorFailure: Parameters<
                typeof markReleaseFailed
              >[0]["failure"] = failure;
              if (transient && input.owesCancellation) {
                errorFailure = holdOutcomeColumns("cancellation_owed");
              } else if (input.isStaffs && isDefiniteRejection(cause)) {
                errorFailure = leftForStaff;
              }
              return markReleaseFailed({
                ...input,
                failure: errorFailure,
              });
            })
          );
          if (Predicate.isString(outcome)) return outcome;
          yield* markReleaseFailed({
            ...input,
            failure:
              input.isStaffs && outcome.leaveForStaff ? leftForStaff : failure,
          });
          return { refused: outcome.refused } satisfies DotyposHoldRefusal;
        }),
      });
    })
  );
}
