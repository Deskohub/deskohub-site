import { expect, mock, test } from "bun:test";
import { nativeApp } from "@deskohub/workspace-domain/features/account/native-app";
import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import type { OrderKind } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";

const lookupFailure = (message: string) =>
  new EffectDrizzleQueryError({
    query: "",
    params: [],
    cause: new Error(message),
  });

let orderKind: Effect.Effect<OrderKind | undefined, EffectDrizzleQueryError> =
  Effect.undefined;

const orderKindModule = await import("../../../order/backend/order-kind");
mock.module("../../../order/backend/order-kind", () => ({
  ...orderKindModule,
  findOrderKind: () => orderKind,
}));

const { findPaymentReturnAppDestination } = await import(
  "./payment-return-app-destination"
);

const passOrderId = workspaceReservationIdSchema.make(
  "00000000-0000-4000-8000-000000000001"
);
const reservationOrderId = workspaceReservationIdSchema.make(
  "synthetic-reservation"
);

const find = (
  input: Parameters<typeof findPaymentReturnAppDestination>[0],
  storedTarget: Effect.Effect<
    PaymentReturnTarget | undefined,
    EffectDrizzleQueryError
  >
) =>
  Effect.runPromise(
    findPaymentReturnAppDestination(input).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(WorkspaceReservationRepository)({
            findPaymentReturnTarget: () => storedTarget,
          }),
          // The mocked order lookup reads no database.
          Layer.succeed(WorkspaceDatabase, {
            get db(): never {
              throw new Error("Synthetic database outage");
            },
            transaction: () =>
              Effect.die(new Error("Synthetic database outage")),
          })
        )
      )
    )
  );

test("returns a pass purchase to the target its return named", async () => {
  orderKind = Effect.succeed("pass-purchase");
  expect(
    await find(
      { orderId: passOrderId, passReturnTarget: "native-app" },
      Effect.succeed("web-app")
    )
  ).toEqual(
    Option.some(
      `${nativeApp.scheme}://passes/purchases/${passOrderId}?after=payment`
    )
  );
});

test("returns a reservation to the target its checkout stored", async () => {
  orderKind = Effect.succeed("reservation");
  expect(
    await find(
      { orderId: passOrderId, passReturnTarget: "native-app" },
      Effect.succeed("native-app")
    )
  ).toEqual(
    Option.some(
      `${nativeApp.scheme}://reservations/${passOrderId}?after=payment`
    )
  );
  expect(
    await find({ orderId: reservationOrderId }, Effect.succeed("native-app"))
  ).toEqual(
    Option.some(
      `${nativeApp.scheme}://reservations/${reservationOrderId}?after=payment`
    )
  );
});

test("names no app screen when no target was stored", async () => {
  expect(await find({ orderId: reservationOrderId }, Effect.undefined)).toEqual(
    Option.none()
  );
});

test("reads failed lookups as no app screen", async () => {
  orderKind = Effect.fail(lookupFailure("Synthetic order lookup outage"));
  expect(
    await find(
      { orderId: passOrderId, passReturnTarget: "native-app" },
      Effect.fail(lookupFailure("Synthetic reservation lookup outage"))
    )
  ).toEqual(Option.none());
});
