import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { PaymentReturnTarget } from "@/features/checkout/payment-return-target";
import type { OrderKind } from "@/features/order";

const findOrderKind = mock(() =>
  Effect.succeed<OrderKind | undefined>(undefined)
);
const orderKindModule = await import(
  "@deskohub/workspace-backend/features/order/backend/order-kind"
);
mock.module(
  "@deskohub/workspace-backend/features/order/backend/order-kind",
  () => ({ ...orderKindModule, findOrderKind })
);

const { checkoutPaymentReturnGet, handleCheckoutPaymentReturn } = await import(
  "./checkout-payment-return-route.server"
);

const originalDatabase = WorkspaceDatabase.Default;
const originalReservations = WorkspaceReservationRepository.Live;

afterEach(() => {
  WorkspaceDatabase.Default = originalDatabase;
  WorkspaceReservationRepository.Live = originalReservations;
});

const unusedDatabase: Layer.Layer<WorkspaceDatabase> = Layer.effect(
  WorkspaceDatabase,
  Effect.sync(() => ({
    get db(): never {
      throw new Error(
        "Synthetic payment return test must not read WorkspaceDatabase.db."
      );
    },
    transaction: () =>
      Effect.die(
        new Error(
          "Synthetic payment return test must not open a database transaction."
        )
      ),
  }))
);

const passOrderId = crypto.randomUUID();

const invoke = async (
  search = "",
  {
    params = { locale: "en-US", orderId: "order-id" },
    stored = undefined,
    lookupFails = false,
    orderKind = undefined,
  }: {
    readonly params?: { readonly locale: string; readonly orderId: string };
    readonly stored?: PaymentReturnTarget;
    readonly lookupFails?: boolean;
    readonly orderKind?: OrderKind;
  } = {}
) => {
  const lookups: string[] = [];
  const reservations = Layer.mock(WorkspaceReservationRepository, {
    findPaymentReturnTarget: (orderId) =>
      Effect.suspend(() => {
        lookups.push(orderId);
        return lookupFails
          ? Effect.fail(
              new EffectDrizzleQueryError({
                query: "select",
                params: [],
                cause: new Error("synthetic outage"),
              })
            )
          : Effect.succeed(stored);
      }),
  });
  findOrderKind.mockImplementation(() => Effect.succeed(orderKind));
  const response = await handleCheckoutPaymentReturn(
    new Request(
      `https://deskohub.test/en-US/checkout/pay/return/order-id${search}`
    ),
    { params: Promise.resolve(params) }
  ).pipe(
    Effect.provide(Layer.merge(reservations, unusedDatabase)),
    Effect.runPromise
  );
  return { response, lookups };
};

const expectReturnHeaders = (response: Response) => {
  expect(response.status).toBe(307);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.has("set-cookie")).toBe(false);
};

describe("checkout pay return route", () => {
  test("hands a cookie-less provider return to the protected status page", async () => {
    const { response, lookups } = await invoke("?paymentid=synthetic-payment");

    expectReturnHeaders(response);
    expect(response.headers.get("location")).toBe(
      "https://deskohub.test/en-US/reservation/status/order-id"
    );
    expect(await response.text()).toBe("");
    expect(lookups).toEqual(["order-id"]);
  });

  test("preserves explicit return outcomes for status reconciliation", async () => {
    for (const outcome of ["success", "cancelled"]) {
      const { response } = await invoke(`?outcome=${outcome}`);

      expectReturnHeaders(response);
      expect(response.headers.get("location")).toBe(
        `https://deskohub.test/en-US/reservation/status/order-id?outcome=${outcome}`
      );
    }
  });

  test("discards unknown outcomes and provider query parameters", async () => {
    const { response } = await invoke(
      "?outcome=untrusted&paymentid=synthetic-payment&redirectUrl=https://elsewhere.test&accessToken=untrusted"
    );

    expect(response.headers.get("location")).toBe(
      "https://deskohub.test/en-US/reservation/status/order-id"
    );
  });

  test.each([
    [
      "native-app",
      (): string => "deskohub://reservations/order-id?after=payment",
    ],
    [
      "web-app",
      (): string =>
        expect.stringMatching(
          /^https?:\/\/[^/?]+\/app\/reservations\/order-id\?after=payment$/
        ),
    ],
  ] as const)(
    "returns a %s checkout to its app screen after success and cancellation",
    async (stored, location) => {
      for (const search of ["", "?outcome=cancelled"]) {
        const { response } = await invoke(search, { stored });

        expectReturnHeaders(response);
        expect(response.headers.get("location")).toEqual(location());
      }
    }
  );

  test.each([
    [
      "native-app",
      (): string => `deskohub://passes/purchases/${passOrderId}?after=payment`,
    ],
    [
      "web-app",
      (): string =>
        expect.stringMatching(
          new RegExp(
            `^https?://[^/?]+/app/passes/purchases/${passOrderId}\\?after=payment$`
          )
        ),
    ],
  ] as const)(
    "returns a pass purchase to the %s screen its return names",
    async (target, location) => {
      const { response, lookups } = await invoke(
        `?outcome=success&passReturnTarget=${target}`,
        {
          params: { locale: "en-US", orderId: passOrderId },
          orderKind: "pass-purchase",
        }
      );

      expectReturnHeaders(response);
      expect(response.headers.get("location")).toEqual(location());
      expect(lookups).toEqual([]);
    }
  );

  test("ignores a pass target on an order that is not a pass purchase", async () => {
    const { response } = await invoke("?passReturnTarget=native-app", {
      params: { locale: "en-US", orderId: passOrderId },
    });

    expect(response.headers.get("location")).toBe(
      `https://deskohub.test/en-US/reservation/status/${passOrderId}`
    );
  });

  test("never lets the query choose an app destination", async () => {
    const { response } = await invoke(
      "?returnTarget=native-app&target=web-app"
    );

    expect(response.headers.get("location")).toBe(
      "https://deskohub.test/en-US/reservation/status/order-id"
    );
  });

  test("returns to the site status page when the target lookup fails", async () => {
    const { response } = await invoke("?outcome=cancelled", {
      lookupFails: true,
    });

    expectReturnHeaders(response);
    expect(response.headers.get("location")).toBe(
      "https://deskohub.test/en-US/reservation/status/order-id?outcome=cancelled"
    );
  });

  test("rejects invalid route params", async () => {
    for (const params of [
      { locale: "en-US", orderId: "" },
      { locale: "fr-FR", orderId: "order-id" },
    ]) {
      const { response, lookups } = await invoke("", {
        params,
        stored: "native-app",
      });
      expect(response.status).toBe(404);
      expect(lookups).toEqual([]);
    }
  });
});

test("the local return route opens its own database and repository for each lookup", async () => {
  let databaseBuilds = 0;
  let repositoryBuilds = 0;
  const lookups: string[] = [];
  let storedTarget: PaymentReturnTarget | undefined = "native-app";
  WorkspaceDatabase.Default = Layer.unwrap(
    Effect.sync(() => {
      databaseBuilds += 1;
      return unusedDatabase;
    })
  );
  WorkspaceReservationRepository.Live = Layer.unwrap(
    Effect.sync(() => {
      repositoryBuilds += 1;
      return Layer.mock(WorkspaceReservationRepository, {
        findPaymentReturnTarget: (orderId) =>
          Effect.sync(() => {
            lookups.push(orderId);
            return storedTarget;
          }),
      });
    })
  );
  findOrderKind.mockImplementation(() => Effect.undefined);

  const appResponse = await checkoutPaymentReturnGet(
    new Request(
      "https://deskohub.test/en-US/checkout/pay/return/order-id?outcome=success"
    ),
    { params: Promise.resolve({ locale: "en-US", orderId: "order-id" }) }
  );

  expectReturnHeaders(appResponse);
  expect(appResponse.headers.get("location")).toBe(
    "deskohub://reservations/order-id?after=payment"
  );
  expect(databaseBuilds).toBe(1);
  expect(repositoryBuilds).toBe(1);
  expect(lookups).toEqual(["order-id"]);

  storedTarget = undefined;
  const webFallback = await checkoutPaymentReturnGet(
    new Request(
      "https://deskohub.test/en-US/checkout/pay/return/order-id?outcome=cancelled"
    ),
    { params: Promise.resolve({ locale: "en-US", orderId: "order-id" }) }
  );

  expectReturnHeaders(webFallback);
  expect(webFallback.headers.get("location")).toBe(
    "https://deskohub.test/en-US/reservation/status/order-id?outcome=cancelled"
  );
  expect(databaseBuilds).toBe(2);
  expect(repositoryBuilds).toBe(2);
});
