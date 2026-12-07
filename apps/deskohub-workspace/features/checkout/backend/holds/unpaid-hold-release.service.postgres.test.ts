import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  type DotyposReservationId,
  DotyposReservationIdSchema,
  type DotyposReservationStatus,
  DotyposService,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import {
  type IWorkspaceReservationRepository,
  WorkspaceReservationRepository,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { workspaceReservations } from "@/db/schema";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  type ReservationFixtureInput,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  type WorkspacePostgresTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  HoldCancellationInProgress,
  UnpaidHoldRelease,
  type UnpaidHoldReleaseRequest,
} from "./unpaid-hold-release.service";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

const dotyposUnavailable = (operation: DotyposUnavailable["operation"]) =>
  new DotyposUnavailable({ operation, reason: "server" });

describe.skipIf(!postgresDatabase)(
  "UnpaidHoldRelease.release on Postgres",
  () => {
    let postgres: WorkspacePostgresTestDatabase;
    beforeAll(() => {
      postgres = requireValue(postgresDatabase, "Workspace test Postgres");
    });
    const created: WorkspaceReservationId[] = [];

    afterEach(async () => {
      if (created.length === 0) return;
      await postgres.db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.id, created))
        .pipe(Effect.runPromise);
      created.length = 0;
    });

    const reservationsLayer = () =>
      WorkspaceReservationRepository.Default.pipe(
        Layer.provide(postgres.layer)
      );

    /** Runs an operation of another run against the same database. */
    const elsewhere = <A, E>(
      operation: (
        reservations: IWorkspaceReservationRepository
      ) => Effect.Effect<A, E>
    ) =>
      WorkspaceReservationRepository.pipe(
        Effect.flatMap(operation),
        Effect.provide(reservationsLayer())
      );

    const newReservation = async (input: ReservationFixtureInput) => {
      const row = await workspaceFixtures(postgres.db)
        .reservation(input)
        .pipe(Effect.runPromise);
      created.push(row.id);
      return row;
    };

    const rowOf = async (id: WorkspaceReservationId) => {
      const [row] = await postgres.db
        .select()
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id))
        .pipe(Effect.runPromise);
      return requireValue(row, "reservation row");
    };

    const stateOf = (id: WorkspaceReservationId) =>
      Effect.promise(() => rowOf(id)).pipe(
        Effect.map((row) => row.reservationState)
      );

    /**
     * Dotypos behind its service mock. Each hold reads as `status`, and each
     * call records the reservation's local state when it was made, so a test
     * sees where the call fell relative to the claim.
     */
    const makeDotypos = (
      reservationId: WorkspaceReservationId,
      status: DotyposReservationStatus = "NEW"
    ) => {
      const calls: string[] = [];
      const getReservationStatus = mock<
        typeof DotyposService.Service.getReservationStatus
      >(() =>
        stateOf(reservationId).pipe(
          Effect.tap((state) =>
            Effect.sync(() => calls.push(`getReservationStatus while ${state}`))
          ),
          Effect.as<DotyposReservationStatus>(status)
        )
      );
      const cancelReservation = mock<
        typeof DotyposService.Service.cancelReservation
      >(() =>
        stateOf(reservationId).pipe(
          Effect.tap((state) =>
            Effect.sync(() => calls.push(`cancelReservation while ${state}`))
          ),
          Effect.asVoid
        )
      );
      return { calls, getReservationStatus, cancelReservation };
    };
    type Dotypos = ReturnType<typeof makeDotypos>;

    const release = (request: UnpaidHoldReleaseRequest, dotypos: Dotypos) =>
      UnpaidHoldRelease.pipe(
        Effect.flatMap((holds) => holds.release(request)),
        Effect.provide(
          UnpaidHoldRelease.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                reservationsLayer(),
                Layer.mock(DotyposService, {
                  getReservationStatus: dotypos.getReservationStatus,
                  cancelReservation: dotypos.cancelReservation,
                })
              )
            )
          )
        ),
        Effect.result,
        Effect.runPromise
      );

    const heldHold = () => newReservation({ stage: { reservation: "held" } });

    /** The release left the hold to another run's claim until `staleAt`. */
    const expectInProgressUntil = (
      outcome: Awaited<ReturnType<typeof release>>,
      staleAt: Temporal.Instant
    ) => {
      expect(outcome._tag).toBe("Success");
      const success = outcome._tag === "Success" ? outcome.success : undefined;
      assert(success instanceof HoldCancellationInProgress);
      expect(success.staleAt.toString()).toBe(staleAt.toString());
    };

    /** The current claim's stamp, as its claimant holds it. */
    const claimStampOf = async (id: WorkspaceReservationId) =>
      (await rowOf(id)).updatedAt;

    /** Another run, holding the current claim, marks it cancelled. */
    const finishElsewhere = (id: WorkspaceReservationId) =>
      Effect.promise(() => claimStampOf(id)).pipe(
        Effect.flatMap((claimedAt) =>
          elsewhere((reservations) =>
            reservations.markCancelled({
              id,
              claimedAt,
              cancelledAt: Temporal.Now.instant(),
            })
          )
        ),
        Effect.orDie
      );

    /**
     * Another run finds this run's claim stale and takes it over: the claim
     * is backdated past the staleness window first.
     */
    const takeOverElsewhere = (id: WorkspaceReservationId) =>
      postgres.db
        .update(workspaceReservations)
        .set({ updatedAt: Temporal.Now.instant().subtract({ hours: 1 }) })
        .where(eq(workspaceReservations.id, id))
        .pipe(
          Effect.andThen(
            elsewhere((reservations) =>
              reservations.takeOverStaleCancellation({
                id,
                staleBefore: Temporal.Now.instant().subtract({ minutes: 10 }),
              })
            )
          ),
          Effect.orDie
        );

    /** A late payment's release of the hold the reservation names. */
    const latePayment = (hold: {
      readonly id: WorkspaceReservationId;
      readonly dotyposReservationId: DotyposReservationId | null;
    }): UnpaidHoldReleaseRequest => ({
      reason: "late_payment",
      reservationId: hold.id,
      originalDotyposReservationId: requireValue(
        hold.dotyposReservationId,
        "Dotypos hold ID"
      ),
    });

    describe("for an expired hold", () => {
      const holdExpiredAt = Temporal.Instant.from("2026-07-01T08:00:00Z");

      const holdExpiresAt = Temporal.Instant.from("2026-07-01T07:50:00Z");

      const expired = (hold: {
        readonly id: WorkspaceReservationId;
        readonly dotyposReservationId: DotyposReservationId | null;
      }) =>
        ({
          reason: "hold_expired",
          reservationId: hold.id,
          expectedHold: {
            dotyposReservationId: requireValue(
              hold.dotyposReservationId,
              "Dotypos hold ID"
            ),
            reservationHoldExpiresAt: holdExpiresAt,
          },
          holdExpiredAt,
        }) satisfies UnpaidHoldReleaseRequest;

      /** An expired hold in `stage`, past its deadline. */
      const expiredHold = (
        reservation: "held" | "cancelling" | "cancellation_failed",
        overrides: ReservationFixtureInput["overrides"] = {}
      ) =>
        newReservation({
          stage: { reservation },
          overrides: { reservationHoldExpiresAt: holdExpiresAt, ...overrides },
        });

      /**
       * Every hold cleanup releases: a fresh claim, a re-claim of a
       * cancellation that failed before, and a takeover of a stale claim an
       * interrupted run left.
       */
      const releasableHolds = [
        ["a held hold", () => expiredHold("held")],
        [
          "a hold whose cancellation failed before",
          () =>
            expiredHold("cancellation_failed", {
              failureCode: "dotypos_cancel_failed",
            }),
        ],
        [
          "a stale cancellation an interrupted run left",
          () =>
            expiredHold("cancelling", {
              updatedAt: Temporal.Now.instant().subtract({ hours: 1 }),
            }),
        ],
      ] as const;

      test.each(releasableHolds)(
        "claims %s, then cancels it once Dotypos reports it NEW and records the expiry",
        async (_, makeHold) => {
          const hold = await makeHold();
          const dotypos = makeDotypos(hold.id, "NEW");

          const outcome = await release(expired(hold), dotypos);

          expect(outcome).toMatchObject({
            _tag: "Success",
            success: {
              released: { id: hold.id, reservationState: "cancelling" },
            },
          });
          expect(dotypos.calls).toEqual([
            "getReservationStatus while cancelling",
            "cancelReservation while cancelling",
          ]);
          expect(dotypos.getReservationStatus).toHaveBeenCalledWith(
            hold.dotyposReservationId
          );
          expect(dotypos.cancelReservation).toHaveBeenCalledWith(
            hold.dotyposReservationId
          );
          expect(await rowOf(hold.id)).toMatchObject({
            reservationState: "cancelled",
            reservationHoldExpiredAt: holdExpiredAt,
          });
        }
      );

      test.each(releasableHolds)(
        "records the cancellation of %s that Dotypos already cancelled without cancelling again",
        async (_, makeHold) => {
          const hold = await makeHold();
          const dotypos = makeDotypos(hold.id, "CANCELLED");

          const outcome = await release(expired(hold), dotypos);

          expect(outcome).toMatchObject({
            _tag: "Success",
            success: { released: { id: hold.id } },
          });
          expect(dotypos.calls).toEqual([
            "getReservationStatus while cancelling",
          ]);
          expect(await rowOf(hold.id)).toMatchObject({
            reservationState: "cancelled",
            reservationHoldExpiredAt: holdExpiredAt,
          });
        }
      );

      test.each(releasableHolds)(
        "refuses %s that Dotypos confirmed and marks its cancellation failed",
        async (_, makeHold) => {
          const hold = await makeHold();
          const dotypos = makeDotypos(hold.id, "CONFIRMED");

          const outcome = await release(expired(hold), dotypos);

          expect(outcome).toMatchObject({
            _tag: "Success",
            success: { refused: "CONFIRMED" },
          });
          expect(dotypos.calls).toEqual([
            "getReservationStatus while cancelling",
          ]);
          expect(dotypos.cancelReservation).not.toHaveBeenCalled();
          expect(await rowOf(hold.id)).toMatchObject({
            reservationState: "cancellation_failed",
            failureCode: "dotypos_cancel_failed",
          });
        }
      );

      test.each(releasableHolds)(
        "marks the cancellation of %s failed when its status can't be read",
        async (_, makeHold) => {
          const hold = await makeHold();
          const dotypos = makeDotypos(hold.id);
          dotypos.getReservationStatus.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("getReservationStatus"))
          );

          const outcome = await release(expired(hold), dotypos);

          expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "DotyposUnavailable" },
          });
          expect(dotypos.cancelReservation).not.toHaveBeenCalled();
          expect(await rowOf(hold.id)).toMatchObject({
            reservationState: "cancellation_failed",
            failureCode: "dotypos_cancel_failed",
          });
        }
      );

      test("leaves a fresh cancellation another run claimed to that run until it is stale", async () => {
        const hold = await expiredHold("cancelling");
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(expired(hold), dotypos);

        expectInProgressUntil(outcome, hold.updatedAt.add({ minutes: 10 }));
        expect(dotypos.calls).toEqual([]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelling",
          updatedAt: hold.updatedAt,
        });
      });

      const replacedHolds = [
        [
          "another Dotypos hold",
          { dotyposReservationId: DotyposReservationIdSchema.make("other") },
        ],
        [
          "another deadline",
          { reservationHoldExpiresAt: holdExpiresAt.add({ minutes: 10 }) },
        ],
      ] as const;

      for (const stage of ["held", "cancelling"] as const) {
        test.each(replacedHolds)(
          `leaves a ${stage} reservation that carries %s alone`,
          async (_, replaced) => {
            const original = await expiredHold(stage, {
              updatedAt: Temporal.Now.instant().subtract({ hours: 1 }),
            });
            const request = expired(original);
            await postgres.db
              .update(workspaceReservations)
              .set(replaced)
              .where(eq(workspaceReservations.id, original.id))
              .pipe(Effect.runPromise);
            const replacement = await rowOf(original.id);
            const dotypos = makeDotypos(original.id);

            const outcome = await release(request, dotypos);

            expect(outcome).toMatchObject({
              _tag: "Success",
              success: "unclaimed",
            });
            expect(dotypos.calls).toEqual([]);
            expect(await rowOf(original.id)).toStrictEqual(replacement);
          }
        );
      }

      test("leaves a paid hold alone", async () => {
        const hold = await newReservation({
          stage: { reservation: "held", payment: "paid" },
          overrides: { reservationHoldExpiresAt: holdExpiresAt },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(expired(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "unreleasable",
        });
        expect(dotypos.calls).toEqual([]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "held",
          updatedAt: hold.updatedAt,
        });
      });

      test("marks the cancellation failed when Dotypos can't cancel the NEW hold", async () => {
        const hold = await expiredHold("held");
        const dotypos = makeDotypos(hold.id, "NEW");
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        const outcome = await release(expired(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DotyposUnavailable" },
        });
        expect(dotypos.getReservationStatus).toHaveBeenCalledTimes(1);
        expect(dotypos.cancelReservation).toHaveBeenCalledTimes(1);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "dotypos_cancel_failed",
        });
      });

      test("reports a changed state when another run finished the cancellation first", async () => {
        const hold = await expiredHold("held");
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          finishElsewhere(hold.id)
        );

        const outcome = await release(expired(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "state_changed",
        });
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelled",
          reservationHoldExpiredAt: null,
        });
      });

      test("records nothing once another run took over its claim", async () => {
        const hold = await expiredHold("held");
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          takeOverElsewhere(hold.id).pipe(Effect.asVoid)
        );

        const outcome = await release(expired(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "state_changed",
        });
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelling",
          reservationHoldExpiredAt: null,
        });
      });

      test("leaves the failure to the run that took over its claim", async () => {
        const hold = await expiredHold("held");
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          takeOverElsewhere(hold.id).pipe(
            Effect.andThen(Effect.fail(dotyposUnavailable("cancelReservation")))
          )
        );

        const outcome = await release(expired(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DotyposUnavailable" },
        });
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelling",
          failureCode: null,
        });
      });
    });

    describe("for a late payment", () => {
      test("reads the live status before the claim, then cancels a NEW hold", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id, "NEW");

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { released: { id: hold.id } },
        });
        expect(dotypos.calls).toEqual([
          "getReservationStatus while held",
          "cancelReservation while cancelling",
        ]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelled",
          reservationHoldExpiredAt: null,
        });
      });

      test("records a cancellation Dotypos already made without cancelling again", async () => {
        const hold = await newReservation({
          stage: { reservation: "cancellation_failed" },
          overrides: { failureCode: "dotypos_cancel_failed" },
        });
        const dotypos = makeDotypos(hold.id, "CANCELLED");

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { released: { id: hold.id } },
        });
        expect(dotypos.calls).toEqual([
          "getReservationStatus while cancellation_failed",
        ]);
        expect((await rowOf(hold.id)).reservationState).toBe("cancelled");
      });

      test("refuses a hold Dotypos confirmed without claiming it", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id, "CONFIRMED");

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { refused: "CONFIRMED" },
        });
        expect(dotypos.calls).toEqual(["getReservationStatus while held"]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "held",
          updatedAt: hold.updatedAt,
        });
      });

      test("leaves the hold untouched when its status can't be read", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.getReservationStatus.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("getReservationStatus"))
        );

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DotyposUnavailable" },
        });
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "held",
          updatedAt: hold.updatedAt,
        });
      });

      test("marks the cancellation failed when Dotypos can't cancel the hold", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DotyposUnavailable" },
        });
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "dotypos_cancel_failed",
        });
      });

      test("waits out a fresh cancellation another run owns", async () => {
        const hold = await newReservation({
          stage: { reservation: "cancelling" },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(latePayment(hold), dotypos);

        expectInProgressUntil(outcome, hold.updatedAt.add({ minutes: 10 }));
        expect(dotypos.calls).toEqual([]);
        expect((await rowOf(hold.id)).reservationState).toBe("cancelling");
      });

      test("finishes a stale cancellation an interrupted run left", async () => {
        const hold = await newReservation({
          stage: { reservation: "cancelling" },
          overrides: {
            updatedAt: Temporal.Now.instant().subtract({ hours: 1 }),
          },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { released: { id: hold.id } },
        });
        expect(dotypos.calls).toEqual([
          "getReservationStatus while cancelling",
          "cancelReservation while cancelling",
        ]);
        expect((await rowOf(hold.id)).reservationState).toBe("cancelled");
      });

      test("reports a reservation that is already cancelled as released", async () => {
        const hold = await newReservation({
          stage: { reservation: "cancelled" },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "already_released",
        });
        expect(dotypos.calls).toEqual([]);
      });

      test("leaves a confirmed reservation alone", async () => {
        const hold = await newReservation({
          stage: { reservation: "confirmed", payment: "paid" },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "unreleasable",
        });
        expect(dotypos.calls).toEqual([]);
        expect((await rowOf(hold.id)).reservationState).toBe("confirmed");
      });

      test("leaves a hold another run claimed after the status read", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.getReservationStatus.mockImplementationOnce(() =>
          elsewhere((reservations) =>
            reservations.claimCancellation({
              id: hold.id,
              cause: "hold_expired",
            })
          ).pipe(Effect.orDie, Effect.as("NEW" as const))
        );

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "unclaimed",
        });
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect((await rowOf(hold.id)).reservationState).toBe("cancelling");
      });

      test("accepts a cancellation another run finished first", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          finishElsewhere(hold.id)
        );

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "already_released",
        });
        expect((await rowOf(hold.id)).reservationState).toBe("cancelled");
      });

      test("releases the original hold after another recovery settled a replacement on the reservation", async () => {
        // Another recovery resumed a held replacement and settled it: the
        // reservation now names the replacement's hold and is paid.
        const settled = await newReservation({
          stage: { reservation: "held", payment: "paid" },
        });
        const replacementId = requireValue(
          settled.dotyposReservationId,
          "replacement hold ID"
        );
        const originalDotyposReservationId = DotyposReservationIdSchema.make(
          `original-hold-${crypto.randomUUID()}`
        );
        const dotypos = makeDotypos(settled.id);
        dotypos.getReservationStatus.mockImplementation((id) =>
          Effect.succeed(id === replacementId ? "CONFIRMED" : "CANCELLED")
        );

        const outcome = await release(
          {
            reason: "late_payment",
            reservationId: settled.id,
            originalDotyposReservationId,
          },
          dotypos
        );

        // The original hold reads cancelled, and the paid reservation can't
        // be claimed, so the stale run leaves both holds alone.
        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "unclaimed",
        });
        expect(dotypos.getReservationStatus.mock.calls).toEqual([
          [originalDotyposReservationId],
        ]);
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(settled.id)).toMatchObject({
          reservationState: "held",
          paymentState: "paid",
          dotyposReservationId: replacementId,
          updatedAt: settled.updatedAt,
        });
      });

      test("fails when another run left the claimed hold in another state", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.promise(() => claimStampOf(hold.id)).pipe(
            Effect.flatMap((claimedAt) =>
              elsewhere((reservations) =>
                reservations.markCancellationFailed({
                  id: hold.id,
                  claimedAt,
                  failureCode: "dotypos_cancel_failed",
                })
              )
            ),
            Effect.orDie
          )
        );

        const outcome = await release(latePayment(hold), dotypos);

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceReservationStateError" },
        });
        expect((await rowOf(hold.id)).reservationState).toBe(
          "cancellation_failed"
        );
      });
    });

    describe("for an agent's rotated hold", () => {
      test("claims the hold, then cancels it once Dotypos reports it NEW", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id, "NEW");

        const outcome = await release(
          { reason: "agent_rotated", reservationId: hold.id },
          dotypos
        );

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { released: { id: hold.id } },
        });
        expect(dotypos.calls).toEqual([
          "getReservationStatus while cancelling",
          "cancelReservation while cancelling",
        ]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancelled",
          reservationHoldExpiredAt: null,
        });
      });

      test("records a cancellation Dotypos already made without cancelling again", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id, "CANCELLED");

        const outcome = await release(
          { reason: "agent_rotated", reservationId: hold.id },
          dotypos
        );

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { released: { id: hold.id } },
        });
        expect(dotypos.calls).toEqual([
          "getReservationStatus while cancelling",
        ]);
        expect((await rowOf(hold.id)).reservationState).toBe("cancelled");
      });

      test("refuses a hold Dotypos confirmed and marks its cancellation failed", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id, "CONFIRMED");

        const outcome = await release(
          { reason: "agent_rotated", reservationId: hold.id },
          dotypos
        );

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: { refused: "CONFIRMED" },
        });
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "checkout_supersession_cancel_failed",
        });
      });

      test.each([
        ["its status can't be read", "getReservationStatus"],
        ["Dotypos can't cancel it", "cancelReservation"],
      ] as const)(
        "marks the cancellation failed when %s",
        async (_, operation) => {
          const hold = await heldHold();
          const dotypos = makeDotypos(hold.id);
          dotypos[operation].mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable(operation))
          );

          const outcome = await release(
            { reason: "agent_rotated", reservationId: hold.id },
            dotypos
          );

          expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "DotyposUnavailable" },
          });
          expect(await rowOf(hold.id)).toMatchObject({
            reservationState: "cancellation_failed",
            failureCode: "checkout_supersession_cancel_failed",
          });
        }
      );

      test("leaves a hold whose payment started", async () => {
        const hold = await newReservation({
          stage: { reservation: "held", payment: "pending" },
        });
        const dotypos = makeDotypos(hold.id);

        const outcome = await release(
          { reason: "agent_rotated", reservationId: hold.id },
          dotypos
        );

        expect(outcome).toMatchObject({
          _tag: "Success",
          success: "unclaimed",
        });
        expect(dotypos.calls).toEqual([]);
        expect(await rowOf(hold.id)).toMatchObject({
          reservationState: "held",
          updatedAt: hold.updatedAt,
        });
      });

      test("fails when another run finished the cancellation first", async () => {
        const hold = await heldHold();
        const dotypos = makeDotypos(hold.id);
        dotypos.cancelReservation.mockImplementationOnce(() =>
          finishElsewhere(hold.id)
        );

        const outcome = await release(
          { reason: "agent_rotated", reservationId: hold.id },
          dotypos
        );

        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceReservationStateError" },
        });
        expect((await rowOf(hold.id)).reservationState).toBe("cancelled");
      });
    });
  }
);
