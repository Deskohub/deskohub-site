import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposRejected,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { Effect, Layer } from "effect";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "@/shared/backend/queue/queue-publisher";
import { mockWorkerHost } from "@/shared/testing/google-oidc.test-utils";
import {
  availabilityTags,
  reservationRecordTags,
} from "@/shared/utils/cache-tags";

const revalidateTag = mock(
  (_tag: string, _profile: { readonly expire: number }) => undefined
);

const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, revalidateTag }));

const { ReservationWriteInvalidation } = await import(
  "@deskohub/workspace-backend/shared/dotypos-reservation-write-invalidation"
);
const { registerCacheTagExpiry } = await import(
  "@deskohub/workspace-backend/shared/cache-tag-expiry"
);
const { NextCacheTagExpiry } = await import(
  "@/shared/backend/cache-invalidation"
);
registerCacheTagExpiry(NextCacheTagExpiry);

const failure = new DotyposRejected({
  operation: "cancelReservation",
  reason: "invalid-response",
  message: "Synthetic timeout",
});
const reservationId = DotyposReservationIdSchema.make("1");
const booking = {
  customerId: DotyposCustomerIdSchema.make("1"),
  tableId: DotyposTableIdSchema.make("1"),
  seats: 1,
  startDate: new Date("2026-06-01T10:00:00.000Z"),
  endDate: new Date("2026-06-01T12:00:00.000Z"),
};
const sampleReservation: DotyposReservation = {
  id: reservationId,
  _branchId: DotyposBranchIdSchema.make("1"),
  _cloudId: DotyposCloudIdSchema.make("1"),
  startDate: "2026-06-01T10:00:00.000Z",
  endDate: "2026-06-01T12:00:00.000Z",
  seats: "1",
  status: "CONFIRMED",
};
const getTables = mock(() => Effect.succeed([]));
const dotypos = Layer.mock(DotyposService, {
  createReservation: () => Effect.succeed(sampleReservation),
  updateReservation: () => Effect.succeed(sampleReservation),
  cancelReservation: () => Effect.fail(failure),
  confirmReservation: () => Effect.succeed(sampleReservation),
  setReservationStatusIf: () => Effect.succeed(sampleReservation),
  restoreCancelledReservation: () =>
    Effect.succeed({
      _tag: "Restored" as const,
      reservation: sampleReservation,
    }),
  getTables,
});

const runWithDotypos = <A, E>(
  use: (service: DotyposService["Service"]) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    Effect.result(
      Effect.flatMap(DotyposService, use).pipe(
        Effect.provide(
          ReservationWriteInvalidation.pipe(Layer.provide(dotypos))
        )
      )
    )
  );

beforeEach(() => {
  revalidateTag.mockReset();
  revalidateTag.mockImplementation(() => undefined);
});

describe("Dotypos reservation writes", () => {
  test("expire shared availability and reservation records after each occupancy write", async () => {
    await runWithDotypos((service) =>
      Effect.all([
        service.createReservation({ ...booking, status: "CONFIRMED" }),
        service.updateReservation({ reservationId, note: "updated" }),
        service.restoreCancelledReservation({
          reservationId,
          expectedBooking: booking,
        }),
      ])
    );

    expect(revalidateTag.mock.calls).toEqual([
      [availabilityTags.reservations, { expire: 1 }],
      [reservationRecordTags.records, { expire: 1 }],
      [availabilityTags.reservations, { expire: 1 }],
      [reservationRecordTags.records, { expire: 1 }],
      [availabilityTags.reservations, { expire: 1 }],
      [reservationRecordTags.records, { expire: 1 }],
    ]);
  });

  test("expire only the reservation records when a hold is confirmed", async () => {
    await runWithDotypos((service) =>
      service.confirmReservation(reservationId)
    );

    expect(revalidateTag.mock.calls).toEqual([
      [reservationRecordTags.records, { expire: 1 }],
    ]);
  });

  test.each([
    [
      "CANCELLED",
      [availabilityTags.reservations, reservationRecordTags.records],
    ],
    ["CONFIRMED", [reservationRecordTags.records]],
  ] as const)(
    "expire what a checked change to %s affects",
    async (status, tags) => {
      await runWithDotypos((service) =>
        service.setReservationStatusIf({
          reservationId,
          status,
          check: () => Effect.void,
        })
      );
      expect(revalidateTag.mock.calls).toEqual(
        tags.map((tag) => [tag, { expire: 1 }])
      );
    }
  );

  test("expire the snapshot even when a write fails", async () => {
    const result = await runWithDotypos((service) =>
      service.cancelReservation(reservationId)
    );

    expect(result._tag).toBe("Failure");
    expect(revalidateTag).toHaveBeenCalledTimes(2);
  });

  test("keep the write result when cache invalidation throws", async () => {
    revalidateTag.mockImplementation(() => {
      throw new Error("Route rendered outside a request");
    });

    const result = await runWithDotypos((service) =>
      service.createReservation({ ...booking, status: "CONFIRMED" })
    );

    expect(result).toMatchObject({
      _tag: "Success",
      success: sampleReservation,
    });
  });

  test("leave reads untouched", async () => {
    await runWithDotypos((service) => service.getTables());

    expect(getTables).toHaveBeenCalledTimes(1);
    expect(revalidateTag).not.toHaveBeenCalled();
  });
});

test("a failed background reservation write still enqueues one deduplicated batch", async () => {
  await mockWorkerHost({
    WORKSPACE_RUNTIME_HOST: "container",
    VERCEL_ENV: "production",
  });
  const { runWithFrontendInvalidation } = await import(
    "@/shared/backend/queue/frontend-invalidation-client"
  );
  const publish = mock((_publication: QueuePublication) =>
    Effect.succeed("published" as const)
  );
  const result = await runWithDotypos((service) =>
    runWithFrontendInvalidation(
      service
        .confirmReservation(reservationId)
        .pipe(Effect.andThen(service.cancelReservation(reservationId))),
      "synthetic-generation"
    ).pipe(Effect.provideService(QueuePublisher, { publish }))
  );
  expect(result._tag).toBe("Failure");
  expect(result).toMatchObject({ failure });
  expect(publish.mock.calls).toEqual([
    [
      {
        topic: "workspace-cache-invalidation",
        message: {
          tags: [reservationRecordTags.records, availabilityTags.reservations],
        },
        options: { idempotencyKey: "synthetic-generation" },
      },
    ],
  ]);
  expect(revalidateTag).not.toHaveBeenCalled();
});

test("redelivery publishes reservation tags when a prior write committed before enqueue failed", async () => {
  await mockWorkerHost({
    WORKSPACE_RUNTIME_HOST: "container",
    VERCEL_ENV: "production",
  });
  const { runWithFrontendInvalidation, reservationInvalidationTags } =
    await import("@/shared/backend/queue/frontend-invalidation-client");
  let committed = false;
  const publish = mock<QueuePublisher["Service"]["publish"]>(() =>
    Effect.succeed("published" as const)
  );
  publish.mockImplementationOnce((publication) =>
    Effect.fail(new QueueMessageSendError({ topic: publication.topic }))
  );
  const run = (generation: string, replay: boolean) =>
    runWithDotypos((service) =>
      runWithFrontendInvalidation(
        Effect.suspend(() =>
          committed
            ? Effect.void
            : service.confirmReservation(reservationId).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    committed = true;
                  })
                )
              )
        ),
        generation,
        replay ? reservationInvalidationTags : []
      ).pipe(Effect.provideService(QueuePublisher, { publish }))
    );

  const failed = await run("first-delivery", false);
  expect(failed._tag).toBe("Failure");
  expect(committed).toBe(true);
  expect((await run("redelivery", true))._tag).toBe("Success");
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({
      message: { tags: reservationInvalidationTags },
    })
  );
});
