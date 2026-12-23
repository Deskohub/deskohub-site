import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import {
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer } from "effect";
import { CacheInvalidation } from "./cache-invalidation";
import { ReservationWriteInvalidation } from "./dotypos-reservation-write-invalidation";

const reservationId = DotyposReservationIdSchema.make("1");
const customerId = DotyposCustomerIdSchema.make("1");
const expectedNoteLine = "synthetic marker";
const expectedBooking = {
  customerId,
  tableId: DotyposTableIdSchema.make("1"),
  seats: 1,
  startDate: new Date("2026-06-01T10:00:00.000Z"),
  endDate: new Date("2026-06-01T12:00:00.000Z"),
};

const unavailable = (operation: DotyposUnavailable["operation"]) =>
  Effect.fail(new DotyposUnavailable({ operation, reason: "timeout" }));

const dotypos = ReservationWriteInvalidation.pipe(
  Layer.provide(
    Layer.mock(DotyposService, {
      cancelReservation: () => unavailable("cancelReservation"),
      confirmReservation: () => unavailable("confirmReservation"),
      setReservationStatusIfMatches: () =>
        unavailable("setReservationStatusIfMatches"),
      reassignReservationCustomerIfMatches: () =>
        unavailable("reassignReservationCustomerIfMatches"),
      expireCustomer: () => unavailable("expireCustomer"),
    })
  )
);

/** The tags a write clears. Every write here fails, and still clears them. */
const clearedBy = async <A, E>(
  write: (service: DotyposService["Service"]) => Effect.Effect<A, E>
) => {
  const cleared: WorkspaceCacheTag[] = [];
  await Effect.runPromise(
    Effect.flatMap(DotyposService, write).pipe(
      Effect.provide(dotypos),
      Effect.provideService(CacheInvalidation, {
        invalidate: (tags) => Effect.sync(() => cleared.push(...tags)),
      }),
      Effect.flip
    )
  );
  return cleared;
};

const setStatus =
  (status: "CONFIRMED" | "CANCELLED") => (service: DotyposService["Service"]) =>
    service.setReservationStatusIfMatches({
      reservationId,
      status,
      expectedBooking,
      expectedNoteLine,
    });

const records = workspaceCacheTag(workspaceCacheTags.reservationRecords);

describe("conditional Dotypos reservation writes", () => {
  test("a conditional cancel clears what a plain cancel clears", async () => {
    const plain = await clearedBy((service) =>
      service.cancelReservation(reservationId)
    );
    expect(plain).toEqual([
      workspaceCacheTag(workspaceCacheTags.reservations),
      records,
    ]);
    expect(await clearedBy(setStatus("CANCELLED"))).toEqual(plain);
  });

  test("a conditional confirmation clears what a plain confirmation clears", async () => {
    const plain = await clearedBy((service) =>
      service.confirmReservation(reservationId)
    );
    expect(plain).toEqual([records]);
    expect(await clearedBy(setStatus("CONFIRMED"))).toEqual(plain);
  });

  test("a customer change clears the reservation records only", async () => {
    expect(
      await clearedBy((service) =>
        service.reassignReservationCustomerIfMatches({
          reservationId,
          customerId,
          expectedBooking,
          expectedNoteLine,
        })
      )
    ).toEqual([records]);
  });
});

test("a customer write clears no reservation tags", async () => {
  expect(
    await clearedBy((service) => service.expireCustomer(customerId))
  ).toEqual([]);
});
