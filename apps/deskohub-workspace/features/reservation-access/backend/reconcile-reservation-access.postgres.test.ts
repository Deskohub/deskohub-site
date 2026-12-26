import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { type EmailDeliveryId, EmailDeliveryIdSchema } from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomePinIdSchema,
  IgloohomeRequestError,
  IgloohomeService,
} from "@deskohub/igloohome";
import { safeReservationSelection } from "@deskohub/workspace-backend/features/administration/administration-read-core";
import { getAdministrationReservationStatus } from "@deskohub/workspace-backend/features/administration/reservation-status";
import { reservationStatusCondition } from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import {
  AccessDeliveryRefresh,
  FulfillmentLedger,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { reconcileReservationAccess } from "@deskohub/workspace-backend/features/reservation-access/backend/reconcile-reservation-access";
import { eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { workspaceReservations } from "@/db/schema";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "@/features/reservation-access/backend/reservation-access.service";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await connectWorkspacePostgresTestDatabase();
const now = Temporal.Instant.from("2099-12-01T10:00:00Z");
const start = Temporal.Instant.from("2099-12-06T09:10:00Z");
const end = Temporal.Instant.from("2099-12-06T10:50:00Z");

describe.skipIf(!database)("reconcile Dotypos reservation access", () => {
  if (!database) return;
  const ids: WorkspaceReservationId[] = [];
  afterAll(async () => {
    await database.pool.query(
      "delete from reservation_access_grants where workspace_reservation_id = any($1)",
      [ids]
    );
    await database.pool.query(
      "delete from workspace_reservations where id = any($1)",
      [ids]
    );
  });

  let nextDotyposId = 800_000_000 + Math.floor(Math.random() * 100_000_000);
  const setup = async () => {
    const { id, dotyposReservationId } = await Effect.runPromise(
      workspaceFixtures(database.db).reservation({
        overrides: {
          dotyposReservationId: DotyposReservationIdSchema.make(
            String(nextDotyposId++)
          ),
        },
        stage: {
          reservation: "confirmed",
          payment: "paid",
          fulfillment: "fulfilled",
        },
      })
    );
    ids.push(id);
    if (!dotyposReservationId) throw new Error("Missing fixture booking");
    let booking: DotyposReservation = {
      id: dotyposReservationId,
      _cloudId: DotyposCloudIdSchema.make("test-cloud"),
      _branchId: DotyposBranchIdSchema.make("test-branch"),
      startDate: start.toString(),
      endDate: end.toString(),
      status: "CONFIRMED",
      seats: "1",
    };
    let reject = false;
    const issue = mock(() =>
      reject
        ? Effect.fail(
            new IgloohomeRequestError({
              operation: "issue_hourly_algopin",
              outcome: "rejected",
              message: "fixture rejection",
            })
          )
        : Effect.succeed({
            pin: AlgoPinSchema.make("246813579"),
            pinId: IgloohomePinIdSchema.make(crypto.randomUUID()),
          })
    );
    const deliver = mock((_id: WorkspaceReservationId) => Effect.void);
    const getReservationsByIds = mock((ids: readonly (typeof booking.id)[]) =>
      Effect.succeed(
        new Map(ids.includes(booking.id) ? [[booking.id, booking]] : [])
      )
    );
    const layer = Layer.mergeAll(
      ReservationAccessService.Default,
      FulfillmentLedger.Default,
      Layer.mock(ReservationFulfillment, { run: deliver }),
      Layer.mock(DotyposService, { getReservationsByIds })
    ).pipe(
      Layer.provideMerge(ReservationAccessRepository.WithSecureRandom),
      Layer.provideMerge(WorkspaceReservationRepository.Default),
      Layer.provide(
        Layer.mock(IgloohomeService, { issueHourlyAlgoPin: issue })
      ),
      Layer.provideMerge(database.layer)
    );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<typeof layer>>,
      at = now
    ) =>
      Effect.runPromise(
        TestClock.setTime(at.epochMilliseconds).pipe(
          Effect.andThen(effect),
          Effect.provide(TestClock.layer()),
          Effect.provide(layer)
        )
      );
    await run(
      Effect.flatMap(ReservationAccessService, (access) =>
        access.issueForReservation({
          reservationId: id,
          reservedFrom: start,
          reservedUntil: end,
        })
      )
    );
    return {
      id,
      issue,
      deliver,
      change: (patch: Partial<DotyposReservation>) => {
        booking = { ...booking, ...patch };
      },
      reject: () => {
        reject = true;
      },
      accept: () => {
        reject = false;
      },
      reconcile: (at = now, callbackId = dotyposReservationId) =>
        run(reconcileReservationAccess(callbackId, at).pipe(Effect.ignore), at),
      getReservationsByIds,
      run,
      grant: () =>
        run(
          Effect.flatMap(ReservationAccessService, (access) =>
            access.loadGrant(id)
          )
        ),
      confirmRemoved: () =>
        run(
          Effect.flatMap(ReservationAccessService, (access) =>
            access.confirmProviderCredentialRemoved(id, "expired")
          )
        ),
      deliveryState: async () =>
        (
          await database.pool.query<{ fulfillment_state: string }>(
            "select fulfillment_state from workspace_reservations where id = $1",
            [id]
          )
        ).rows[0]?.fulfillment_state,
    };
  };

  test.each(["with", "without"] as const)(
    "dates a cancellation made in Dotypos for a booking %s door access",
    async (access) => {
      const fixture = await setup();
      if (access === "without") {
        await database.pool.query(
          "delete from reservation_access_grants where workspace_reservation_id = $1",
          [fixture.id]
        );
      }
      const readBooking = async () => {
        const { rows } = await database.pool.query<{
          seen: string | null;
          updated_at: string;
        }>(
          "select dotypos_cancellation_seen_at::text as seen, updated_at::text from workspace_reservations where id = $1",
          [fixture.id]
        );
        return rows[0];
      };
      const before = await readBooking();

      fixture.change({ status: "CANCELLED" });
      await fixture.reconcile();
      await fixture.reconcile(now.add({ hours: 48 }));
      const seen = await readBooking();
      expect(Temporal.Instant.from(seen?.seen ?? "").equals(now)).toBe(true);
      // Claims are stamped by it, so a sighting must not move it.
      expect(seen?.updated_at).toBe(before?.updated_at);

      fixture.change({ status: "CONFIRMED" });
      await fixture.reconcile();
      expect((await readBooking())?.seen).toBeNull();
    }
  );

  test("ignores an unknown Workspace reservation", async () => {
    const fixture = await setup();
    await fixture.reconcile(now, DotyposReservationIdSchema.make("-1"));
    expect(fixture.getReservationsByIds).not.toHaveBeenCalled();
    expect(fixture.issue).toHaveBeenCalledTimes(1);
    expect(fixture.deliver).not.toHaveBeenCalled();
  });

  test.each([
    { label: "an earlier date", hours: -24, minutes: 0, issuances: 2 },
    { label: "a later date", hours: 24, minutes: 0, issuances: 2 },
    { label: "a same-day time change", hours: 0, minutes: 5, issuances: 1 },
  ])(
    "refreshes access after moving to $label",
    async ({ hours, minutes, issuances }) => {
      const fixture = await setup();
      const newStart = start.add({ hours, minutes });
      const newEnd = end.add({ hours, minutes });
      fixture.change({
        startDate: newStart.toString(),
        endDate: newEnd.toString(),
      });
      await fixture.reconcile();
      expect(await fixture.grant()).toMatchObject({
        state: "issued",
        accessStartsAt: newStart,
        accessEndsAt: newEnd,
      });
      expect(await fixture.deliveryState()).toBe("not_started");
      expect(fixture.deliver).toHaveBeenCalledWith(fixture.id);
      await fixture.reconcile();
      expect(fixture.issue).toHaveBeenCalledTimes(issuances);
    }
  );

  test("finds a booking moved later after its old grant ended", async () => {
    const fixture = await setup();
    await fixture.reconcile(end.add({ minutes: 1 }));
    expect(await fixture.grant()).toMatchObject({
      state: "issued",
      accessEndsAt: end,
    });
    const movedStart = start.add({ hours: 24 });
    const movedEnd = end.add({ hours: 24 });
    fixture.change({
      startDate: movedStart.toString(),
      endDate: movedEnd.toString(),
    });
    await fixture.reconcile(end.add({ hours: 2 }));
    expect(await fixture.grant()).toMatchObject({
      state: "issued",
      accessStartsAt: movedStart,
    });
    expect(fixture.issue).toHaveBeenCalledTimes(2);
  });

  test("does not retire a newer grant from a stale cancellation snapshot", async () => {
    const fixture = await setup();
    const old = await fixture.grant();
    if (!old) throw new Error("Missing initial grant");
    const movedStart = start.add({ hours: 24 });
    fixture.change({
      startDate: movedStart.toString(),
      endDate: end.add({ hours: 24 }).toString(),
    });
    await fixture.reconcile();
    await fixture.run(
      Effect.flatMap(ReservationAccessRepository, (repository) =>
        repository.markUncertain({
          id: old.id,
          reservationId: fixture.id,
          expectedIssued: old,
          failureCode: "dotypos_reservation_cancelled",
          failedAt: now,
        })
      )
    );
    expect(await fixture.grant()).toMatchObject({
      state: "issued",
      accessStartsAt: movedStart,
    });
  });

  test("an in-flight sender cannot settle the next delivery generation", async () => {
    const fixture = await setup();
    await database.pool.query(
      "update workspace_reservations set fulfillment_state = 'processing' where id = $1",
      [fixture.id]
    );
    fixture.change({
      startDate: start.add({ hours: 24 }).toString(),
      endDate: end.add({ hours: 24 }).toString(),
    });
    await fixture.reconcile();
    const claimed = await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.claimPaidFulfillment({
          id: fixture.id,
          staleProcessingBefore: now,
        })
      )
    );
    expect(claimed?.accessDeliveryRefreshAt).toBeInstanceOf(Temporal.Instant);
    const oldDelivery = EmailDeliveryIdSchema.make(
      "old-customer-access-delivery"
    );
    const newDelivery = EmailDeliveryIdSchema.make(
      "new-customer-access-delivery"
    );
    const settle = (
      deliveryId: typeof oldDelivery,
      refreshAt: Temporal.Instant | null
    ) =>
      fixture.run(
        Effect.flatMap(FulfillmentLedger, (ledger) =>
          ledger.markAwaitingCustomerEmailDelivery({
            id: fixture.id,
            customerEmailDeliveryId: deliveryId,
            expectedActiveCustomerEmailDeliveryId: null,
          })
        ).pipe(Effect.provideService(AccessDeliveryRefresh, refreshAt))
      );
    await expect(settle(oldDelivery, null)).rejects.toMatchObject({
      _tag: "WorkspaceReservationDeliveryGenerationSupersededError",
    });
    await settle(newDelivery, claimed?.accessDeliveryRefreshAt ?? null);
    expect(await fixture.deliveryState()).toBe("awaiting_delivery");
  });

  test("a webhook for superseded access cannot fulfill a failed refresh", async () => {
    const fixture = await setup();
    const oldDelivery = EmailDeliveryIdSchema.make(
      "old-customer-access-webhook"
    );
    await database.pool.query(
      "update workspace_reservations set active_customer_email_delivery_id = $1 where id = $2",
      [oldDelivery, fixture.id]
    );
    fixture.change({
      startDate: start.add({ hours: 24 }).toString(),
      endDate: end.add({ hours: 24 }).toString(),
    });
    await fixture.reconcile();
    const [refresh] = (
      await database.pool.query<{
        access_delivery_refresh_after_accepted: boolean;
      }>(
        "select access_delivery_refresh_after_accepted from workspace_reservations where id = $1",
        [fixture.id]
      )
    ).rows;
    expect(refresh?.access_delivery_refresh_after_accepted).toBe(true);
    fixture.change({
      startDate: start.add({ hours: 48 }).toString(),
      endDate: end.add({ hours: 48 }).toString(),
    });
    await fixture.reconcile();
    const [laterRefresh] = (
      await database.pool.query<{
        access_delivery_refresh_after_accepted: boolean;
        active_customer_email_delivery_id: string | null;
      }>(
        "select access_delivery_refresh_after_accepted, active_customer_email_delivery_id from workspace_reservations where id = $1",
        [fixture.id]
      )
    ).rows;
    expect(laterRefresh).toMatchObject({
      access_delivery_refresh_after_accepted: true,
      active_customer_email_delivery_id: null,
    });
    const previousFailure = now.subtract({ minutes: 1 });
    await database.pool.query(
      "update workspace_reservations set fulfillment_state = 'failed', fulfillment_failure_code = 'fulfillment_email_failed', fulfillment_failed_at = $1 where id = $2",
      [previousFailure.toString(), fixture.id]
    );
    const applied = await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId: oldDelivery,
          fulfilledAt: now,
        })
      )
    );
    expect(applied).toBeNull();
    expect(await fixture.deliveryState()).toBe("failed");
  });

  test("preserves historical fulfillment when a refreshed delivery bounces", async () => {
    const fixture = await setup();
    fixture.change({
      startDate: start.add({ hours: 24 }).toString(),
      endDate: end.add({ hours: 24 }).toString(),
    });
    await fixture.reconcile();
    const deliveryId = EmailDeliveryIdSchema.make(
      "refreshed-then-bounced-delivery"
    );
    await fixture.run(
      Effect.gen(function* () {
        const ledger = yield* FulfillmentLedger;
        const claimed = yield* ledger.claimPaidFulfillment({
          id: fixture.id,
          staleProcessingBefore: now,
        });
        if (!claimed?.fulfilledAt || !claimed.accessDeliveryRefreshAt)
          throw new Error("Missing refresh claim");
        yield* ledger
          .markAwaitingCustomerEmailDelivery({
            id: fixture.id,
            customerEmailDeliveryId: deliveryId,
            expectedActiveCustomerEmailDeliveryId: null,
          })
          .pipe(
            Effect.provideService(
              AccessDeliveryRefresh,
              claimed.accessDeliveryRefreshAt
            )
          );
        const bounced = yield* ledger.markCustomerEmailDeliveryFailed({
          customerEmailDeliveryId: deliveryId,
          failureCode: "fulfillment_email_failed",
          failedAt: now,
        });
        expect(bounced).toMatchObject({
          fulfillmentState: "failed",
          fulfilledAt: claimed.fulfilledAt,
        });
        const delivered = yield* ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId: deliveryId,
          fulfilledAt: now.add({ seconds: 1 }),
        });
        expect(delivered?.fulfillmentState).toBe("fulfilled");
      })
    );
  });

  const deliverRefresh = Effect.fnUntraced(function* (
    id: WorkspaceReservationId,
    deliveryId: EmailDeliveryId
  ) {
    const ledger = yield* FulfillmentLedger;
    const claimed = yield* ledger.claimPaidFulfillment({
      id,
      staleProcessingBefore: now,
    });
    if (!claimed) throw new Error("Missing refresh claim");
    yield* ledger
      .markAwaitingCustomerEmailDelivery({
        id,
        customerEmailDeliveryId: deliveryId,
        expectedActiveCustomerEmailDeliveryId:
          claimed.activeCustomerEmailDeliveryId ?? null,
      })
      .pipe(
        Effect.provideService(
          AccessDeliveryRefresh,
          claimed.accessDeliveryRefreshAt ?? null
        )
      );
  });

  const moveOneDay = (fixture: Awaited<ReturnType<typeof setup>>) => {
    fixture.change({
      startDate: start.add({ hours: 24 }).toString(),
      endDate: end.add({ hours: 24 }).toString(),
    });
    return fixture.reconcile();
  };

  const newDeliveryId = () =>
    EmailDeliveryIdSchema.make(`refresh-${crypto.randomUUID()}`);

  const isAccessUpdateFailed = (id: WorkspaceReservationId) =>
    Effect.runPromise(
      Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
        reservations.isAccessUpdateFailed(id)
      ).pipe(
        Effect.provide(
          WorkspaceReservationRepository.Default.pipe(
            Layer.provide(database.layer)
          )
        )
      )
    );

  /** The staff status and list filters, and the customer's warning. */
  const readReservation = async (id: WorkspaceReservationId) => {
    const [row] = await Effect.runPromise(
      database.db
        .select({
          ...safeReservationSelection,
          complete: sql<boolean>`${reservationStatusCondition("complete")}`,
          inProgress: sql<boolean>`${reservationStatusCondition("in_progress")}`,
          needsAttention: sql<boolean>`${reservationStatusCondition("needs_attention")}`,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id))
    );
    if (!row) throw new Error("Missing reservation");
    return {
      ...row,
      staffStatus: getAdministrationReservationStatus(row).code,
      customerWarned: await isAccessUpdateFailed(id),
    };
  };

  test("a moved booking stays finished on its first delivery date through every send outcome", async () => {
    const fixture = await setup();
    const { fulfilledAt: firstDeliveredAt } = await readReservation(fixture.id);
    if (!firstDeliveredAt) throw new Error("Missing first delivery");
    const expectFinished = async (fulfillmentState: string) => {
      const row = await readReservation(fixture.id);
      expect(row).toMatchObject({
        fulfillmentState,
        complete: true,
        inProgress: false,
      });
      expect(row.fulfilledAt?.toString()).toBe(firstDeliveredAt.toString());
    };

    await moveOneDay(fixture);
    await expectFinished("not_started");

    const deliveryId = newDeliveryId();
    await fixture.run(deliverRefresh(fixture.id, deliveryId));
    await expectFinished("awaiting_delivery");

    await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFailed({
          customerEmailDeliveryId: deliveryId,
          failureCode: "fulfillment_email_failed",
          failedAt: now,
        })
      )
    );
    await expectFinished("failed");

    // The failure stays claimable, so the send is retried.
    const retryId = newDeliveryId();
    await fixture.run(deliverRefresh(fixture.id, retryId));
    await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId: retryId,
          fulfilledAt: now.add({ minutes: 5 }),
        })
      )
    );
    await expectFinished("fulfilled");

    // Verdicts at or before the resend's own delivery change nothing.
    const bounce = (failedAt: Temporal.Instant) =>
      fixture.run(
        Effect.flatMap(FulfillmentLedger, (ledger) =>
          ledger.markCustomerEmailDeliveryFailed({
            customerEmailDeliveryId: retryId,
            failureCode: "fulfillment_email_failed",
            failedAt,
          })
        )
      );
    expect(await bounce(now.add({ minutes: 4 }))).toBeNull();
    expect(await bounce(now.add({ minutes: 5 }))).toBeNull();
    await expectFinished("fulfilled");
    expect(await bounce(now.add({ minutes: 6 }))).not.toBeNull();
    await expectFinished("failed");
  });

  const recordBounce = (
    deliveryId: EmailDeliveryId,
    failedAt: Temporal.Instant
  ) =>
    Effect.flatMap(FulfillmentLedger, (ledger) =>
      ledger.markCustomerEmailDeliveryFailed({
        customerEmailDeliveryId: deliveryId,
        failureCode: "fulfillment_email_failed",
        failedAt,
      })
    );

  test("a bounce keeps a finished booking whose resend overwrote its delivery date", async () => {
    const fixture = await setup();
    await moveOneDay(fixture);
    // Resends once moved the delivery date to their own completion.
    const deliveryId = newDeliveryId();
    const resentAt = Temporal.Now.instant().add({ minutes: 1 });
    await database.pool.query(
      "update workspace_reservations set fulfillment_state = 'fulfilled', fulfilled_at = $1, active_customer_email_delivery_id = $2 where id = $3",
      [resentAt.toString(), deliveryId, fixture.id]
    );

    await fixture.run(recordBounce(deliveryId, resentAt.add({ minutes: 1 })));

    const row = await readReservation(fixture.id);
    expect(row).toMatchObject({
      fulfillmentState: "failed",
      complete: true,
      needsAttention: true,
      customerWarned: true,
      staffStatus: "confirmation_issue",
    });
    expect(row.fulfilledAt).not.toBeNull();
  });

  test("a bounce undoes a first delivery even when the booking moved before it", async () => {
    const fixture = await setup();
    await moveOneDay(fixture);
    await database.pool.query(
      "update workspace_reservations set fulfilled_at = null where id = $1",
      [fixture.id]
    );
    const deliveryId = newDeliveryId();
    await fixture.run(deliverRefresh(fixture.id, deliveryId));
    const deliveredAt = Temporal.Now.instant().add({ minutes: 1 });
    await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId: deliveryId,
          fulfilledAt: deliveredAt,
        })
      )
    );
    expect(await readReservation(fixture.id)).toMatchObject({ complete: true });

    await fixture.run(
      recordBounce(deliveryId, deliveredAt.add({ minutes: 1 }))
    );

    expect(await readReservation(fixture.id)).toMatchObject({
      fulfillmentState: "failed",
      fulfilledAt: null,
      complete: false,
    });
  });

  /** Dates the move `minutes` ago, as if the resend had waited since. */
  const ageAccessUpdate = (id: WorkspaceReservationId, minutes: number) =>
    database.pool.query(
      "update workspace_reservations set access_delivery_refresh_at = now() - make_interval(mins => $1) where id = $2",
      [minutes, id]
    );

  test("a refused new door code needs attention at once, until a later one is issued", async () => {
    const fixture = await setup();
    fixture.reject();
    await moveOneDay(fixture);
    expect(await fixture.grant()).toMatchObject({ state: "failed" });
    expect(await readReservation(fixture.id)).toMatchObject({
      fulfillmentState: "not_started",
      complete: true,
      needsAttention: true,
      customerWarned: true,
      staffStatus: "confirmation_issue",
    });

    fixture.accept();
    await fixture.reconcile();
    expect(await fixture.grant()).toMatchObject({ state: "issued" });
    expect(await readReservation(fixture.id)).toMatchObject({
      complete: true,
      needsAttention: false,
      customerWarned: false,
    });
  });

  test.each(["not_started", "processing", "awaiting_delivery"])(
    "new access details still %s after the grace period need attention, until they are delivered",
    async (state) => {
      const fixture = await setup();
      await moveOneDay(fixture);
      const deliveryId = newDeliveryId();
      await fixture.run(deliverRefresh(fixture.id, deliveryId));
      await database.pool.query(
        "update workspace_reservations set fulfillment_state = $1, active_customer_email_delivery_id = $2 where id = $3",
        [state, state === "not_started" ? null : deliveryId, fixture.id]
      );
      await ageAccessUpdate(fixture.id, 9);
      expect(await readReservation(fixture.id)).toMatchObject({
        needsAttention: false,
        customerWarned: false,
        staffStatus: "delivering_confirmation",
      });

      await ageAccessUpdate(fixture.id, 11);
      expect(await readReservation(fixture.id)).toMatchObject({
        fulfillmentState: state,
        complete: true,
        needsAttention: true,
        customerWarned: true,
        staffStatus: "confirmation_issue",
      });

      await database.pool.query(
        "update workspace_reservations set fulfillment_state = 'awaiting_delivery', active_customer_email_delivery_id = $1 where id = $2",
        [deliveryId, fixture.id]
      );
      await fixture.run(
        Effect.flatMap(FulfillmentLedger, (ledger) =>
          ledger.markCustomerEmailDeliveryFulfilled({
            customerEmailDeliveryId: deliveryId,
            fulfilledAt: now,
          })
        )
      );
      expect(await readReservation(fixture.id)).toMatchObject({
        fulfillmentState: "fulfilled",
        needsAttention: false,
        customerWarned: false,
      });
    }
  );

  test("a cancelled booking's undelivered new access details need no attention", async () => {
    const fixture = await setup();
    fixture.reject();
    await moveOneDay(fixture);
    await database.pool.query(
      "update workspace_reservations set reservation_state = 'cancelled', reservation_cancelled_at = now() where id = $1",
      [fixture.id]
    );
    expect(await readReservation(fixture.id)).toMatchObject({
      needsAttention: false,
      customerWarned: false,
    });
  });

  test("provider acceptance of a resend keeps the first delivery date", async () => {
    const fixture = await setup();
    const before = await readReservation(fixture.id);
    await moveOneDay(fixture);
    await fixture.run(
      Effect.gen(function* () {
        const ledger = yield* FulfillmentLedger;
        const claimed = yield* ledger.claimPaidFulfillment({
          id: fixture.id,
          staleProcessingBefore: now,
        });
        yield* ledger
          .markFulfilled({
            id: fixture.id,
            fulfilledAt: now,
            customerEmailDeliveryId: newDeliveryId(),
          })
          .pipe(
            Effect.provideService(
              AccessDeliveryRefresh,
              claimed?.accessDeliveryRefreshAt ?? null
            )
          );
      })
    );
    const after = await readReservation(fixture.id);
    expect(after.fulfillmentState).toBe("fulfilled");
    expect(after.fulfilledAt?.toString()).toBe(before.fulfilledAt?.toString());
  });

  test("a booking moved before its first delivery finishes on that delivery, and its bounce undoes it", async () => {
    const fixture = await setup();
    await database.pool.query(
      "update workspace_reservations set fulfillment_state = 'processing', fulfilled_at = null where id = $1",
      [fixture.id]
    );
    await moveOneDay(fixture);
    expect(await readReservation(fixture.id)).toMatchObject({
      fulfilledAt: null,
      complete: false,
    });
    const deliveryId = newDeliveryId();
    await fixture.run(deliverRefresh(fixture.id, deliveryId));
    await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFulfilled({
          customerEmailDeliveryId: deliveryId,
          fulfilledAt: now.add({ minutes: 1 }),
        })
      )
    );
    const finished = await readReservation(fixture.id);
    expect(finished.complete).toBe(true);
    expect(finished.fulfilledAt?.toString()).toBe(
      now.add({ minutes: 1 }).toString()
    );
    await fixture.run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        ledger.markCustomerEmailDeliveryFailed({
          customerEmailDeliveryId: deliveryId,
          failureCode: "fulfillment_email_failed",
          failedAt: now.add({ minutes: 2 }),
        })
      )
    );
    expect(await readReservation(fixture.id)).toMatchObject({
      fulfillmentState: "failed",
      fulfilledAt: null,
      complete: false,
    });
  });

  test.each(["not_started", "processing", "awaiting_delivery", "failed"])(
    "a finished booking whose resend is %s can be cancelled",
    async (state) => {
      const fixture = await setup();
      await moveOneDay(fixture);
      await database.pool.query(
        `update workspace_reservations set fulfillment_state = $1,
           active_customer_email_delivery_id = $2,
           fulfillment_failed_at = now(), fulfillment_failure_code = 'fulfillment_email_failed'
         where id = $3`,
        [
          state,
          state === "awaiting_delivery" ? newDeliveryId() : null,
          fixture.id,
        ]
      );
      const claimed = await Effect.runPromise(
        Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
          reservations.claimRequestedCancellation({
            id: fixture.id,
            cause: "operator",
            staleCancellingBefore: now,
          })
        ).pipe(
          Effect.provide(
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(database.layer)
            )
          )
        )
      );
      expect(claimed?.reservationState).toBe("cancelling");
    }
  );

  test.each(["Dotypos", "Workspace"])(
    "invalidates an issued grant after cancellation in %s",
    async (source) => {
      const fixture = await setup();
      if (source === "Dotypos") {
        fixture.change({ status: "CANCELLED" });
      } else {
        await database.pool.query(
          "update workspace_reservations set reservation_state = 'cancelled', reservation_cancelled_at = now() where id = $1",
          [fixture.id]
        );
      }
      await fixture.reconcile();
      expect(await fixture.grant()).toMatchObject({
        state: "uncertain",
        failureCode: "dotypos_reservation_cancelled",
      });
      expect(await fixture.confirmRemoved()).toMatchObject({
        state: "expired",
      });
      expect(fixture.issue).toHaveBeenCalledTimes(1);
      expect(fixture.deliver).not.toHaveBeenCalled();
    }
  );

  test("leaves a retryable grant and a pending delivery after a provider rejection", async () => {
    const fixture = await setup();
    fixture.reject();
    const newStart = start.subtract({ hours: 24 });
    const newEnd = end.subtract({ hours: 24 });
    fixture.change({
      startDate: newStart.toString(),
      endDate: newEnd.toString(),
    });
    await fixture.reconcile();
    expect(await fixture.grant()).toMatchObject({
      state: "failed",
      accessStartsAt: newStart,
      accessEndsAt: newEnd,
    });
    expect(await fixture.deliveryState()).toBe("not_started");
    expect(fixture.deliver).not.toHaveBeenCalled();
  });
});
