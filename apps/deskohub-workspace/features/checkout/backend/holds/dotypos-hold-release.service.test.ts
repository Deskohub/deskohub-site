import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import {
  DotyposRejected,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposUnavailable,
  DotyposUncertain,
  DotyposVersionConflict,
} from "@deskohub/dotypos";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Exit, Layer } from "effect";
import { dotyposHoldFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type EffectTrace,
  recordEffectTrace,
  startEffectTrace,
} from "@/shared/testing/effect-trace.test-utils";
import { holdReleaseDotypos } from "./hold-release-dotypos.test-utils";

mock.module("server-only", () => ({}));

const { DotyposHoldRelease } = await import("./dotypos-hold-release.service");
const { WorkspaceReservationRepository } = await import(
  "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
);

const succeed =
  <const Value>(value: Value) =>
  () =>
    Effect.succeed(value);
const fail =
  <Error>(error: Error) =>
  () =>
    Effect.fail(error);

const statusReadUnavailable = new DotyposUnavailable({
  operation: "getReservationStatus",
  reason: "timeout",
});
const cancelUnavailable = new DotyposUnavailable({
  operation: "cancelReservation",
  reason: "timeout",
});

const release = async (input: {
  readonly liveStatus: "require_new" | "unchecked";
  readonly failureCode?:
    | "dotypos_cancel_failed"
    | "checkout_supersession_cancel_failed";
  readonly isStaffs?: (booking: DotyposReservation) => boolean;
  readonly reservations?: Partial<
    typeof WorkspaceReservationRepository.Service
  >;
  readonly dotypos?: Partial<typeof DotyposService.Service>;
}) => {
  const trace: EffectTrace = startEffectTrace();
  const exit = await Effect.gen(function* () {
    const holdRelease = yield* DotyposHoldRelease;
    return yield* recordEffectTrace(
      trace,
      holdRelease.release({
        reservationId: workspaceReservationIdSchema.make("reservation-id"),
        claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
        dotyposReservationId: DotyposReservationIdSchema.make(
          "dotypos-reservation-id"
        ),
        liveStatus: input.liveStatus,
        failureCode: input.failureCode ?? "dotypos_cancel_failed",
        ...(input.isStaffs && { isStaffs: input.isStaffs }),
      })
    );
  }).pipe(
    Effect.provide(
      DotyposHoldRelease.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(
              WorkspaceReservationRepository,
              trace.recordCalls("reservations", {
                markCancellationFailed: succeed(undefined),
                ...input.reservations,
              })
            ),
            Layer.mock(
              DotyposService,
              trace.recordCalls("dotypos", {
                ...holdReleaseDotypos({
                  getReservationStatus: succeed("NEW"),
                  cancelReservation: succeed(undefined),
                  ...input.dotypos,
                }),
                ...input.dotypos,
              })
            )
          )
        )
      )
    ),
    Effect.runPromise
  );
  return {
    outcome: Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause),
    trace: trace.entries,
  };
};

describe("DotyposHoldRelease.release", () => {
  test("cancels without reading the live status when the rule leaves it unchecked", async () => {
    const { outcome, trace } = await release({ liveStatus: "unchecked" });

    expect(outcome).toBe("cancelled");
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.cancelReservation(dotypos-reservation-id)",
      ]
    `);
  });

  test("cancels a hold Dotypos still keeps NEW", async () => {
    const { outcome, trace } = await release({ liveStatus: "require_new" });

    expect(outcome).toBe("cancelled");
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.getReservationWithoutCustomer(dotypos-reservation-id)",
        "call dotypos.setReservationStatusIfMatches(reservationId=dotypos-reservation-id, expectedBooking=<Object>, expectedNoteLine=Synthetic hold, expectedCurrentStatus=NEW, status=CANCELLED)",
      ]
    `);
  });

  test("takes a hold Dotypos already cancelled as released", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      dotypos: { getReservationStatus: succeed("CANCELLED") },
    });

    expect(outcome).toBe("already_cancelled");
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.getReservationWithoutCustomer(dotypos-reservation-id)",
      ]
    `);
  });

  test("refuses and marks a hold whose live status isn't NEW", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      failureCode: "checkout_supersession_cancel_failed",
      dotypos: { getReservationStatus: succeed("CONFIRMED") },
    });

    expect(outcome).toEqual({ refused: "CONFIRMED" });
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.getReservationWithoutCustomer(dotypos-reservation-id)",
        "call reservations.markCancellationFailed(id=reservation-id, claimedAt=<Instant>, holdOutcome=null, failureCode=checkout_supersession_cancel_failed)",
      ]
    `);
  });

  test("marks the reservation and keeps the failure when the live status can't be read", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      failureCode: "checkout_supersession_cancel_failed",
      dotypos: { getReservationStatus: fail(statusReadUnavailable) },
    });

    expect(outcome).toBe(statusReadUnavailable);
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.getReservationWithoutCustomer(dotypos-reservation-id)",
        "call reservations.markCancellationFailed(id=reservation-id, claimedAt=<Instant>, holdOutcome=null, failureCode=checkout_supersession_cancel_failed)",
      ]
    `);
  });

  test("marks the reservation and keeps the failure when Dotypos can't cancel", async () => {
    const { outcome, trace } = await release({
      liveStatus: "unchecked",
      dotypos: { cancelReservation: fail(cancelUnavailable) },
    });

    expect(outcome).toBe(cancelUnavailable);
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.cancelReservation(dotypos-reservation-id)",
        "call reservations.markCancellationFailed(id=reservation-id, claimedAt=<Instant>, holdOutcome=null, failureCode=dotypos_cancel_failed)",
      ]
    `);
  });

  test("keeps the Dotypos failure when the failure marker fails too", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      reservations: {
        markCancellationFailed: fail(
          new EffectDrizzleQueryError({
            query: "update reservations",
            params: [],
            cause: Cause.die(new Error("db down")),
          })
        ),
      },
      dotypos: {
        cancelReservation: fail(
          new DotyposRejected({
            operation: "cancelReservation",
            reason: "not-found",
          })
        ),
      },
    });

    expect(outcome).toBeInstanceOf(DotyposRejected);
    expect(trace).toMatchInlineSnapshot(`
      [
        "span dotyposHoldRelease.release",
        "call dotypos.getReservationWithoutCustomer(dotypos-reservation-id)",
        "call dotypos.setReservationStatusIfMatches(reservationId=dotypos-reservation-id, expectedBooking=<Object>, expectedNoteLine=Synthetic hold, expectedCurrentStatus=NEW, status=CANCELLED)",
        "call reservations.markCancellationFailed(id=reservation-id, claimedAt=<Instant>, holdOutcome=null, failureCode=dotypos_cancel_failed)",
        "Error Reservation cancellation failure marker failed (orderId=reservation-id, failureCode=dotypos_cancel_failed, cause=<EffectDrizzleQueryError>) {} in dotyposHoldRelease.release",
      ]
    `);
  });

  const changedMeanwhile = new DotyposVersionConflict({
    operation: "setReservationStatusIfMatches",
    message: "changed",
  });
  const callsOf = (trace: readonly string[]) =>
    trace.flatMap((entry) => /^call \w+\.(\w+)/.exec(entry)?.[1] ?? []);

  test("reads a hold that changed under the cancel again, then cancels it", async () => {
    const cancelReservation = mock<
      typeof DotyposService.Service.cancelReservation
    >(() => Effect.void);
    let conflicts = 1;
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      dotypos: {
        setReservationStatusIfMatches: ({ reservationId }) =>
          conflicts-- > 0
            ? Effect.fail(changedMeanwhile)
            : cancelReservation(reservationId).pipe(
                Effect.as(dotyposHoldFixture(reservationId))
              ),
      },
    });

    expect(outcome).toBe("cancelled");
    expect(cancelReservation).toHaveBeenCalledTimes(1);
    expect(callsOf(trace)).toEqual([
      "getReservationWithoutCustomer",
      "setReservationStatusIfMatches",
      "getReservationWithoutCustomer",
      "setReservationStatusIfMatches",
    ]);
  });

  test("keeps a hold that changes under both cancels", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      dotypos: {
        setReservationStatusIfMatches: () => Effect.fail(changedMeanwhile),
      },
    });

    expect(outcome).toEqual({ refused: "NEW" });
    expect(callsOf(trace).slice(-2)).toEqual([
      "getReservationStatus",
      "markCancellationFailed",
    ]);
  });

  test("keeps a hold whose note staff cleared", async () => {
    const { outcome, trace } = await release({
      liveStatus: "require_new",
      dotypos: {
        getReservationWithoutCustomer: succeed({
          ...dotyposHoldFixture("dotypos-reservation-id"),
          note: " \n",
        }),
      },
    });

    expect(outcome).toEqual({ refused: "NEW" });
    expect(callsOf(trace)).toEqual([
      "getReservationWithoutCustomer",
      "markCancellationFailed",
    ]);
  });

  describe("on the nightly retry (isStaffs)", () => {
    const neverStaffs = () => false;

    const recordMarker = () => {
      const markCancellationFailed = mock<
        typeof WorkspaceReservationRepository.Service.markCancellationFailed
      >(() => Effect.void);
      return { markCancellationFailed };
    };

    test.each([
      [
        "invalid-request on cancel",
        new DotyposRejected({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "invalid-request",
        }),
        "cancel",
      ],
      [
        "not-found on cancel",
        new DotyposRejected({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "not-found",
        }),
        "cancel",
      ],
      [
        "not-found on status read",
        new DotyposRejected({
          operation: "getReservationWithoutCustomer",
          request: "reservation.get",
          reason: "not-found",
        }),
        "read",
      ],
    ] as const)("marks %s as left_for_staff", async (_, failure, stage) => {
      const { markCancellationFailed } = recordMarker();
      const { outcome } = await release({
        liveStatus: "require_new",
        isStaffs: neverStaffs,
        reservations: { markCancellationFailed },
        dotypos:
          stage === "read"
            ? { getReservationWithoutCustomer: fail(failure) }
            : { setReservationStatusIfMatches: fail(failure) },
      });

      expect(outcome).toBe(failure);
      expect(markCancellationFailed).toHaveBeenCalledWith({
        id: workspaceReservationIdSchema.make("reservation-id"),
        claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
        holdOutcome: "left_for_staff",
        failureCode: "dotypos_cancel_failed",
      });
    });

    test.each([
      [
        "timeout",
        new DotyposUnavailable({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "timeout",
        }),
      ],
      [
        "connection loss",
        new DotyposUnavailable({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "transport",
        }),
      ],
      [
        "server error",
        new DotyposUnavailable({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "server",
        }),
      ],
      [
        "rate limit",
        new DotyposUnavailable({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "rate-limited",
        }),
      ],
      [
        "uncertain write",
        new DotyposUncertain({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "timeout",
        }),
      ],
      [
        "replay conflict",
        new DotyposUncertain({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "conflict-after-replay",
        }),
      ],
      [
        "unauthorized",
        new DotyposRejected({
          operation: "setReservationStatusIfMatches",
          request: "reservation.patch",
          reason: "unauthorized",
        }),
      ],
      [
        "invalid-response",
        new DotyposRejected({
          operation: "getReservationWithoutCustomer",
          request: "reservation.get",
          reason: "invalid-response",
        }),
      ],
    ] as const)("keeps %s retryable (holdOutcome null)", async (_, failure) => {
      const { markCancellationFailed } = recordMarker();
      const { outcome } = await release({
        liveStatus: "require_new",
        isStaffs: neverStaffs,
        reservations: { markCancellationFailed },
        dotypos:
          failure.operation === "getReservationWithoutCustomer"
            ? { getReservationWithoutCustomer: fail(failure) }
            : { setReservationStatusIfMatches: fail(failure) },
      });

      expect(outcome).toBe(failure);
      expect(markCancellationFailed).toHaveBeenCalledWith({
        id: workspaceReservationIdSchema.make("reservation-id"),
        claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
        holdOutcome: null,
        failureCode: "dotypos_cancel_failed",
      });
    });

    test("keeps repeated version conflicts retryable while the booking stays NEW", async () => {
      const { markCancellationFailed } = recordMarker();
      const { outcome } = await release({
        liveStatus: "require_new",
        isStaffs: neverStaffs,
        reservations: { markCancellationFailed },
        dotypos: {
          setReservationStatusIfMatches: () => Effect.fail(changedMeanwhile),
        },
      });

      expect(outcome).toEqual({ refused: "NEW" });
      expect(markCancellationFailed).toHaveBeenCalledWith({
        id: workspaceReservationIdSchema.make("reservation-id"),
        claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
        holdOutcome: null,
        failureCode: "dotypos_cancel_failed",
      });
    });

    test("leaves a booking for staff when repeated version conflicts end CONFIRMED", async () => {
      const { markCancellationFailed } = recordMarker();
      const { outcome } = await release({
        liveStatus: "require_new",
        isStaffs: neverStaffs,
        reservations: { markCancellationFailed },
        dotypos: {
          getReservationWithoutCustomer: succeed({
            ...dotyposHoldFixture("dotypos-reservation-id"),
            note: "Synthetic hold",
          }),
          setReservationStatusIfMatches: () => Effect.fail(changedMeanwhile),
          getReservationStatus: succeed("CONFIRMED"),
        },
      });

      expect(outcome).toEqual({ refused: "CONFIRMED" });
      expect(markCancellationFailed).toHaveBeenCalledWith({
        id: workspaceReservationIdSchema.make("reservation-id"),
        claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
        holdOutcome: "left_for_staff",
        failureCode: "dotypos_cancel_failed",
      });
    });
  });

  test("keeps the first (non-retry) definite rejection retryable for the nightly sweep", async () => {
    const markCancellationFailed = mock<
      typeof WorkspaceReservationRepository.Service.markCancellationFailed
    >(() => Effect.void);
    const rejection = new DotyposRejected({
      operation: "setReservationStatusIfMatches",
      request: "reservation.patch",
      reason: "invalid-request",
    });

    const { outcome } = await release({
      liveStatus: "require_new",
      reservations: { markCancellationFailed },
      dotypos: { setReservationStatusIfMatches: fail(rejection) },
    });

    expect(outcome).toBe(rejection);
    expect(markCancellationFailed).toHaveBeenCalledWith({
      id: workspaceReservationIdSchema.make("reservation-id"),
      claimedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
      holdOutcome: null,
      failureCode: "dotypos_cancel_failed",
    });
  });
});
