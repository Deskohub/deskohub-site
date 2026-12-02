import { expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Caller } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result } from "effect";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { ReservationInvoiceService } from "./backend/reservation-invoice.service";
import { manageReservationInvoiceOver } from "./reservation-invoice-rpc-handlers";

const orderId = workspaceReservationIdSchema.make("reservation-synthetic");
const address = {
  line1: "Synthetic street 1",
  city: "Prague",
  postalCode: "11000",
  country: "CZ",
};

const manage = (
  management: Layer.Layer<ReservationInvoiceService>,
  request: Parameters<ReturnType<typeof manageReservationInvoiceOver>>[0]
) =>
  Effect.runPromise(
    Effect.result(manageReservationInvoiceOver(management)(request)).pipe(
      Effect.provideService(Caller, {
        correlationId: crypto.randomUUID(),
        locale: "cs-CZ",
        clientAddress: Option.none(),
        userAgent: Option.none(),
        cookie: `${getReservationAccessCookieName(orderId)}=synthetic-access`,
      })
    )
  );

test("resends the invoice for the caller's reservation access", async () => {
  const requests: unknown[] = [];
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      resendPostOrderInvoice: (access) =>
        Effect.sync(() => {
          requests.push(access);
        }),
    }),
    { operation: "resend", orderId }
  );
  expect(result).toEqual(Result.succeed({ status: "resent" }));
  expect(requests).toEqual([
    { orderId, locale: "cs-CZ", accessCookie: "synthetic-access" },
  ]);
});

test("creates the invoice for a valid buyer address", async () => {
  const requests: unknown[] = [];
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      createPostOrderInvoice: (input) =>
        Effect.sync(() => {
          requests.push(input);
          return { status: "created" as const, delivered: true };
        }),
    }),
    { operation: "create", orderId, address }
  );
  expect(result).toEqual(
    Result.succeed({ status: "created", delivered: true })
  );
  expect(requests).toEqual([
    { orderId, locale: "cs-CZ", accessCookie: "synthetic-access", address },
  ]);
});

test("refuses an invalid buyer address without creating an invoice", async () => {
  let created = false;
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      createPostOrderInvoice: () =>
        Effect.sync(() => {
          created = true;
          return { status: "created" as const, delivered: true };
        }),
    }),
    { operation: "create", orderId, address: { ...address, country: "XX" } }
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ReservationInvoiceUnavailable" },
  });
  expect(created).toBe(false);
});

test("reads a management failure as the invoice being unavailable", async () => {
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      resendPostOrderInvoice: () =>
        Effect.die(new Error("Synthetic Dotypos outage")),
    }),
    { operation: "resend", orderId }
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ReservationInvoiceUnavailable" },
  });
});
