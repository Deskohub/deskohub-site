import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
  IgloohomeService,
} from "@deskohub/igloohome";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  reservationAccessGrants,
  reservationAccessPins,
  workspaceReservations,
} from "@/db/schema";
import { makeTestReservationAuditAttempt } from "@/features/reservation/backend/reservation-audit.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationAccessRepository } from "./reservation-access.repository";
import { ReservationAccessService } from "./reservation-access.service";

const withTriggers = await createWorkspacePostgresSuiteDatabase("access_pins");
// The database after the release that drops what only earlier releases need:
// the application alone keeps the record.
const withoutTriggers =
  await createWorkspacePostgresSuiteDatabase("access_pins_alone");
await withoutTriggers?.pool.query(`
  drop function record_reservation_access_pin() cascade;
  drop function reservation_access_pin_retirement_reason(text, text);
  drop function copy_reservation_access_start() cascade;
  alter table reservation_access_grants drop column reservation_starts_at;
`);

afterAll(async () => {
  await Promise.all([withTriggers?.close(), withoutTriggers?.close()]);
});

const accessCode = "246813579";
const booking = {
  reservedFrom: Temporal.Instant.from("2099-07-01T08:10:00Z"),
  reservedUntil: Temporal.Instant.from("2099-07-01T15:50:00Z"),
};
const movedBy = (duration: Temporal.DurationLike) => ({
  reservedFrom: booking.reservedFrom.add(duration),
  reservedUntil: booking.reservedUntil.add(duration),
});
const firstPin = {
  credential: "synthetic-pin-1",
  from: "2099-07-01T08:00:00Z",
  until: "2099-07-01T16:00:00Z",
};
const nextDayPin = {
  credential: "synthetic-pin-2",
  from: "2099-07-02T08:00:00Z",
  until: "2099-07-02T16:00:00Z",
};

describe.skipIf(!withTriggers).each([
  { name: "while earlier releases may run", database: withTriggers },
  { name: "once the triggers are gone", database: withoutTriggers },
])("the record of a booking's PINs $name", ({ database: suiteDatabase }) => {
  const setUp = async () => {
    const database = requireTestDatabase(suiteDatabase);
    const { id: reservationId } = await Effect.runPromise(
      workspaceFixtures(database.db).reservation({
        stage: {
          reservation: "confirmed",
          payment: "paid",
          fulfillment: "fulfilled",
        },
      })
    );
    let issued = 0;
    let whileIssuing: Effect.Effect<unknown, unknown> = Effect.void;
    const igloohome = Layer.mock(IgloohomeService, {
      issueHourlyAlgoPin: () =>
        Effect.suspend(() => whileIssuing).pipe(
          Effect.orDie,
          Effect.as({
            pin: AlgoPinSchema.make(accessCode),
            pinId: IgloohomePinIdSchema.make(`synthetic-pin-${++issued}`),
          })
        ),
    });
    const layer = Layer.mergeAll(
      ReservationAccessService.Default,
      WorkspaceReservationRepository.Default
    ).pipe(
      Layer.provideMerge(ReservationAccessRepository.Default),
      Layer.provide(Layer.mergeAll(igloohome, NodeCrypto.layer)),
      Layer.provideMerge(database.layer)
    );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<typeof layer>>
    ) => Effect.runPromise(effect.pipe(Effect.provide(layer)));
    const issue = (span: typeof booking) =>
      Effect.flatMap(ReservationAccessService, (access) =>
        access.issueForReservation({ reservationId, ...span })
      );
    const restore = Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const access = yield* ReservationAccessService;
      yield* db
        .update(workspaceReservations)
        .set({ reservationState: "confirmed" })
        .where(eq(workspaceReservations.id, reservationId));
      yield* transaction(
        access.prepareRestoredAccess({
          reservationId,
          ...booking,
          now: Temporal.Now.instant(),
        })
      );
    });
    const cancel = Effect.flatMap(
      WorkspaceReservationRepository,
      (reservations) =>
        reservations.claimAdministrationCancellation({
          audit: makeTestReservationAuditAttempt(),
          id: reservationId,
          staleCancellingBefore: Temporal.Now.instant(),
        })
    );
    return {
      reservationId,
      run,
      issue: (span = booking) => run(issue(span)),
      cancel: () => run(cancel),
      restore: () => run(restore),
      cancelWhileIssuing: () => {
        whileIssuing = cancel.pipe(Effect.provide(layer));
      },
      grant: () =>
        run(
          Effect.flatMap(ReservationAccessRepository, (grants) =>
            grants.findByReservationId(reservationId)
          )
        ),
      pins: () => readPins(database, reservationId),
    };
  };

  const readPins = async (
    database: NonNullable<typeof suiteDatabase>,
    reservationId: WorkspaceReservationId
  ) => {
    const rows = await Effect.runPromise(
      database.db
        .select({ pin: reservationAccessPins })
        .from(reservationAccessPins)
        .innerJoin(
          reservationAccessGrants,
          eq(reservationAccessGrants.id, reservationAccessPins.grantId)
        )
        .where(
          eq(reservationAccessGrants.workspaceReservationId, reservationId)
        )
        .orderBy(reservationAccessPins.issuedAt, reservationAccessPins.id)
    );
    // Compared inside the assertion so a failure never prints the PIN.
    expect(JSON.stringify(rows).includes(accessCode)).toBe(false);
    return rows.map(({ pin }) => ({
      credential: String(pin.providerCredentialId),
      from: pin.validFrom.toString(),
      until: pin.validUntil.toString(),
      retired: pin.retirementReason,
    }));
  };

  test("still lists the first PIN's hours after the booking moves", async () => {
    const f = await setUp();
    await f.issue();
    expect(await f.pins()).toEqual([{ ...firstPin, retired: null }]);

    await f.issue(movedBy({ hours: 24 }));

    expect(await f.pins()).toEqual([
      { ...firstPin, retired: "booking_moved" },
      { ...nextDayPin, retired: null },
    ]);
    expect((await f.grant())?.providerCredentialId).toBe(
      IgloohomePinIdSchema.make("synthetic-pin-2")
    );
  });

  test("lists a slot again when the booking moves back to it", async () => {
    const f = await setUp();
    await f.issue();
    await f.issue(movedBy({ hours: 24 }));
    await f.issue();
    expect(await f.pins()).toEqual([
      { ...firstPin, retired: "booking_moved" },
      { ...nextDayPin, retired: "booking_moved" },
      { ...firstPin, credential: "synthetic-pin-3", retired: null },
    ]);
  });

  test("lists the cancelled PIN beside the one a restored booking gets", async () => {
    const f = await setUp();
    await f.issue();
    await f.cancel();
    await f.restore();
    await f.issue();
    expect(await f.pins()).toEqual([
      { ...firstPin, retired: "booking_cancelled" },
      { ...firstPin, credential: "synthetic-pin-2", retired: null },
    ]);
  });

  test("keeps one PIN when the booking moves within its hours", async () => {
    const f = await setUp();
    await f.issue();
    await f.issue(movedBy({ minutes: 5 }));
    expect(await f.pins()).toEqual([{ ...firstPin, retired: null }]);
  });

  test("says the same of a PIN however its booking was cancelled", async () => {
    const inWorkspace = await setUp();
    await inWorkspace.issue();
    await inWorkspace.cancel();

    const inDotypos = await setUp();
    await inDotypos.issue();
    const grant = await inDotypos.grant();
    if (!grant) throw new Error("Missing grant");
    await inDotypos.run(
      Effect.flatMap(ReservationAccessRepository, (grants) =>
        grants.markUncertain({
          id: grant.id,
          reservationId: inDotypos.reservationId,
          failureCode: "dotypos_reservation_cancelled",
          failedAt: Temporal.Now.instant(),
          expectedIssued: grant,
        })
      )
    );

    // The grant's state differs, and says nothing about the lock.
    expect((await inWorkspace.grant())?.state).toBe("expired");
    expect((await inDotypos.grant())?.state).toBe("uncertain");
    const stillOpens = [{ ...firstPin, retired: "booking_cancelled" }];
    expect(await inWorkspace.pins()).toEqual(stillOpens);
    expect(await inDotypos.pins()).toEqual(stillOpens);
  });

  test("records a PIN the lock issued while its booking was being cancelled", async () => {
    const f = await setUp();
    f.cancelWhileIssuing();
    await expect(f.issue()).rejects.toMatchObject({ outcome: "uncertain" });

    expect((await f.grant())?.state).toBe("expired");
    expect(await f.pins()).toEqual([
      { ...firstPin, retired: "booking_cancelled" },
    ]);
  });

  test("retires the PIN of a lock no longer in use", async () => {
    const f = await setUp();
    await f.issue();
    const database = requireTestDatabase(suiteDatabase);
    await database.pool.query(
      "update reservation_access_grants set device_id = $1 where workspace_reservation_id = $2",
      [IgloohomeDeviceIdSchema.make("synthetic-old-lock"), f.reservationId]
    );
    await expect(f.issue()).rejects.toMatchObject({ outcome: "uncertain" });
    expect(await f.pins()).toEqual([{ ...firstPin, retired: "lock_changed" }]);
  });

  test("leaves no record when issuing rolls back", async () => {
    const f = await setUp();
    const rolledBack = await f.run(
      Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(
          Effect.flatMap(ReservationAccessRepository, (grants) =>
            Effect.gen(function* () {
              const span = {
                accessStartsAt: booking.reservedFrom,
                accessEndsAt: booking.reservedUntil,
              };
              const grant = yield* grants.ensure({
                reservationId: f.reservationId,
                deviceId: IgloohomeDeviceIdSchema.make("fixture-ek1"),
                replacingIssued: null,
                ...span,
              });
              yield* grants.claim({
                id: grant.id,
                reservationId: f.reservationId,
                accessName: "Deskohub synthetic",
                startedAt: Temporal.Now.instant(),
                ...span,
              });
              yield* grants.markIssued({
                id: grant.id,
                reservationId: f.reservationId,
                accessCode: AlgoPinSchema.make(accessCode),
                pinId: IgloohomePinIdSchema.make("synthetic-pin-1"),
                validFrom: Temporal.Instant.from(firstPin.from),
                validUntil: Temporal.Instant.from(firstPin.until),
                issuedAt: Temporal.Now.instant(),
              });
              return yield* Effect.fail("rolled back" as const);
            })
          )
        )
      ).pipe(Effect.flip)
    );
    expect(rolledBack).toBe("rolled back");
    expect(await f.pins()).toEqual([]);
  });
});
