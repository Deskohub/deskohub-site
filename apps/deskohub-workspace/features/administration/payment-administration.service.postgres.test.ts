import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import {
  NetworkError,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
import { NexiServiceMock } from "@deskohub/nexi/backend/service.mock";
import { paymentAdministrationPerCall } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import { AdministrationReservationReads } from "@deskohub/workspace-backend/features/administration/administration-reservation-reads.service";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { Effect, Exit, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { orders, paymentAttempts } from "@/db/schema";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { PaymentAdministrationService } from "./payment-administration.service";
import { insertPreviewPaymentOrders } from "./preview-payment-orders.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();

describe.skipIf(!testDatabase)(
  "PaymentAdministrationService on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const runId = crypto.randomUUID();
    const reservationId = workspaceReservationIdSchema.make(runId);

    const purchaseOrderIds: OrderId[] = [];

    beforeAll(async () => {
      await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          stage: { reservation: "confirmed", payment: "paid" },
          overrides: { id: reservationId },
        })
      );
    });

    afterAll(async () => {
      await testDatabase.pool.query("delete from orders where id = any($1)", [
        purchaseOrderIds,
      ]);
      // Payment attempts cascade with their reservation.
      await testDatabase.pool.query(
        "delete from workspace_reservations where id = $1",
        [reservationId]
      );
    });

    const insertOrder = (
      label: string,
      times: {
        readonly attemptCreatedAt: string;
        readonly providerOrderCreatedAt: string | null;
      },
      options?: {
        readonly orderId?: OrderId;
        readonly provider?: "nexi" | "mock";
      }
    ) => {
      const providerOrderId = NexiOrderIdSchema.make(`${label}-${runId}`);
      return Effect.runPromise(
        testDatabase.db.insert(paymentAttempts).values({
          id: paymentAttemptIdSchema.make(`attempt-${label}-${runId}`),
          ...(options?.orderId === undefined
            ? {
                workspaceReservationId: reservationId,
                orderId: standaloneReservationOrderId(reservationId),
              }
            : { orderId: options.orderId }),
          provider: options?.provider ?? "nexi",
          providerOrderId,
          state: "paid",
          amountValue: 5000,
          amountExponent: 2,
          currency: "CZK",
          createdAt: Temporal.Instant.from(times.attemptCreatedAt),
          providerOrderCreatedAt:
            times.providerOrderCreatedAt === null
              ? null
              : Temporal.Instant.from(times.providerOrderCreatedAt),
        })
      ).then(() => providerOrderId);
    };

    test("filters local orders by provider order creation time, falling back to attempt creation", async () => {
      // The window is far in the past so other suites' orders stay outside it.
      const providerTimeInside = await insertOrder("provider-time-inside", {
        attemptCreatedAt: "2001-09-01T10:00:00Z",
        providerOrderCreatedAt: "2001-08-05T10:00:00Z",
      });
      const attemptTimeFallback = await insertOrder("attempt-time-fallback", {
        attemptCreatedAt: "2001-08-04T10:00:00Z",
        providerOrderCreatedAt: null,
      });
      await insertOrder("provider-time-before", {
        attemptCreatedAt: "2001-08-03T10:00:00Z",
        providerOrderCreatedAt: "2001-07-20T10:00:00Z",
      });
      await insertOrder("provider-time-after", {
        attemptCreatedAt: "2001-08-03T11:00:00Z",
        providerOrderCreatedAt: "2001-08-07T00:00:00Z",
      });

      const result = await Effect.gen(function* () {
        const administration = yield* PaymentAdministrationService;
        return yield* administration.listOrders({
          fromTime: "2001-08-01T00:00:00Z",
          toTime: "2001-08-07T00:00:00Z",
        });
      }).pipe(
        Effect.provide(
          PaymentAdministrationService.Default.pipe(
            Layer.provide(
              Layer.merge(
                testDatabase.layer,
                NexiServiceMock({ listOrders: () => Effect.succeed([]) })
              )
            )
          )
        ),
        Effect.runPromise
      );

      expect(result.items.map(({ orderId }) => orderId).sort()).toEqual(
        [providerTimeInside, attemptTimeFallback].sort()
      );
    });

    test("keeps a reservation payment visible when a newer pass attempt has no reservation and Nexi is unavailable", async () => {
      const reservationOrder = await insertOrder("reservation-in-window", {
        attemptCreatedAt: "2001-09-04T10:00:00Z",
        providerOrderCreatedAt: null,
      });

      const passOrder = await Effect.runPromise(
        testDatabase.db
          .insert(orders)
          .values({
            kind: "pass-purchase",
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              "synthetic-pass-buyer"
            ),
            paymentState: "pending",
            fulfillmentState: "not_started",
          })
          .returning({ id: orders.id })
      );
      const passOrderId = passOrder[0]?.id;
      if (!passOrderId) throw new Error("Pass order was not created");
      purchaseOrderIds.push(passOrderId);
      await insertOrder(
        "unlinked-pass-in-window",
        {
          attemptCreatedAt: "2001-09-05T10:00:00Z",
          providerOrderCreatedAt: null,
        },
        { orderId: passOrderId }
      );

      const result = await Effect.gen(function* () {
        const administration = yield* PaymentAdministrationService;
        return yield* administration.listOrders({
          fromTime: "2001-09-03T00:00:00Z",
          toTime: "2001-09-07T00:00:00Z",
          maxRecords: 1,
        });
      }).pipe(
        Effect.provide(
          PaymentAdministrationService.Default.pipe(
            Layer.provide(
              Layer.merge(
                testDatabase.layer,
                NexiServiceMock({
                  listOrders: () =>
                    Effect.fail(
                      new NetworkError({ message: "Nexi timed out" })
                    ),
                })
              )
            )
          )
        ),
        Effect.runPromise
      );

      expect(result).toMatchObject({
        providerAvailable: false,
        items: [{ orderId: reservationOrder, link: { reservationId } }],
      });
    });

    test("an installed preview shows the same local Nexi orders in payments and invoice reservation details", async () => {
      const previewReservationId = workspaceReservationIdSchema.make(
        crypto.randomUUID()
      );
      const previewPassId = orderIdSchema.make(crypto.randomUUID());
      const previewPassBuyerId = crypto.randomUUID();
      try {
        const ids = await Effect.runPromise(
          insertPreviewPaymentOrders(testDatabase.db, previewReservationId)
        );
        const syntheticNexiOrderId = NexiOrderIdSchema.make(ids.nexiOrderId);
        const syntheticMockOrderId = NexiOrderIdSchema.make(ids.mockOrderId);
        const syntheticPassNexiOrderId = NexiOrderIdSchema.make(
          `preview-pass-nexi-${previewPassId}`
        );
        const syntheticPassMockOrderId = NexiOrderIdSchema.make(
          `preview-pass-mock-${previewPassId}`
        );
        await testDatabase.pool.query(
          "insert into customer_accounts (id) values ($1)",
          [previewPassBuyerId]
        );
        await testDatabase.pool.query(
          `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state)
           values ($1, 'pass-purchase', 'synthetic-preview-pass-buyer', 'pending', 'not_started')`,
          [previewPassId]
        );
        await testDatabase.pool.query(
          `insert into pass_purchases
            (id, buyer_account_id, holder_account_id, product, tier,
             entry_count, status, valid_from, valid_until, quote, locale, created_at)
           values ($1, $2, $2, 'entry-pack', 'open-space',
             5, 'active', '2001-10-01', '2001-10-31', '{}', 'en-US', '2001-10-06T09:00:00Z')`,
          [previewPassId, previewPassBuyerId]
        );
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values([
            {
              id: paymentAttemptIdSchema.make(
                `attempt-pass-nexi-${previewPassId}`
              ),
              orderId: previewPassId,
              provider: "nexi",
              providerOrderId: syntheticPassNexiOrderId,
              state: "paid",
              amountValue: 12_500,
              amountExponent: 2,
              currency: "CZK",
              createdAt: Temporal.Instant.from("2001-10-06T10:00:00Z"),
              providerOrderCreatedAt: Temporal.Instant.from(
                "2001-10-06T10:00:00Z"
              ),
            },
            {
              id: paymentAttemptIdSchema.make(
                `attempt-pass-mock-${previewPassId}`
              ),
              orderId: previewPassId,
              provider: "mock",
              providerOrderId: syntheticPassMockOrderId,
              state: "paid",
              amountValue: 14_000,
              amountExponent: 2,
              currency: "CZK",
              createdAt: Temporal.Instant.from("2001-10-06T11:00:00Z"),
              providerOrderCreatedAt: Temporal.Instant.from(
                "2001-10-06T11:00:00Z"
              ),
            },
          ])
        );
        const runtime = runtimeFor(1878, "api");
        const config = observingConfig({
          ...runtimeSettingsFor(runtime),
          NEXI_API_ORIGIN: "https://nexi.invalid",
          NEXI_API_KEY: "synthetic-nexi-key",
        });
        const providers = previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
          checkoutPayment: "mock",
          dotypos: makePreviewHarness("local-payments").dotypos,
        });

        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
          Object.assign(
            () =>
              Promise.reject(new Error("the global fetch must stay unused")),
            { preconnect: globalThis.fetch.preconnect }
          )
        );
        try {
          const host = Layer.mergeAll(
            testDatabase.layer,
            config.layer,
            providers
          );
          const outcome = await Effect.gen(function* () {
            const administration = yield* PaymentAdministrationService;
            const listed = yield* administration.listOrders({
              fromTime: "2001-10-01T00:00:00Z",
              toTime: "2001-10-07T00:00:00Z",
            });
            const loadedNexi =
              yield* administration.loadOrder(syntheticNexiOrderId);
            const loadedMock =
              yield* administration.loadOrder(syntheticMockOrderId);
            const loadedPassNexi = yield* administration.loadOrder(
              syntheticPassNexiOrderId
            );
            const loadedPassMock = yield* administration.loadOrder(
              syntheticPassMockOrderId
            );
            const reservationOrders =
              yield* administration.loadReservationOrders(previewReservationId);
            const operations = yield* administration.listOperations({});
            const operation = yield* administration.loadOperation(
              NexiOperationIdSchema.make("synthetic-preview-op")
            );
            return {
              listed,
              loadedNexi,
              loadedMock,
              loadedPassNexi,
              loadedPassMock,
              reservationOrders,
              operations,
              operation,
            };
          }).pipe(
            Effect.provide(
              paymentAdministrationPerCall.pipe(Layer.provide(host))
            ),
            Effect.runPromise
          );

          // Invoice cancellation reads its reservation through these sources.
          const standaloneDetail = await Effect.flatMap(
            AdministrationReservationReads,
            (reads) => reads.loadReservation(previewReservationId)
          ).pipe(
            Effect.provide(
              AdministrationReservationReads.StandaloneOverDatabase.pipe(
                Layer.provide(host)
              )
            ),
            Effect.runPromise
          );
          const liveDetail = await Effect.flatMap(
            AdministrationReservationReads,
            (reads) => reads.loadReservation(previewReservationId)
          ).pipe(
            Effect.provide(
              AdministrationReservationReads.LiveOverDatabase.pipe(
                Layer.provide(host)
              )
            ),
            Effect.runPromise
          );
          expect(standaloneDetail?.orders).toEqual(outcome.reservationOrders);
          expect(liveDetail?.orders).toEqual(outcome.reservationOrders);
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(
            [...config.observedConfigKeys].filter((key) => /^NEXI_/.test(key))
          ).toEqual([]);

          expect(outcome.listed).toMatchObject({
            providerAvailable: false,
            truncated: false,
            items: [
              {
                orderId: syntheticPassNexiOrderId,
                provider: null,
                providerAvailable: false,
                providerStatus: "unavailable",
                link: null,
                passLink: {
                  passId: previewPassId,
                  statusLabel: "Paid",
                  amount: { value: 12_500, exponent: 2, currency: "CZK" },
                },
              },
              {
                orderId: syntheticNexiOrderId,
                provider: null,
                providerAvailable: false,
                providerStatus: "unavailable",
                link: {
                  reservationId: previewReservationId,
                  amount: { value: 7500, exponent: 2, currency: "CZK" },
                },
                passLink: null,
              },
            ],
          });
          expect(outcome.loadedNexi).toMatchObject({
            orderId: syntheticNexiOrderId,
            provider: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            link: { reservationId: previewReservationId },
            passLink: null,
          });
          expect(outcome.loadedPassNexi).toMatchObject({
            orderId: syntheticPassNexiOrderId,
            provider: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            link: null,
            passLink: { passId: previewPassId, statusLabel: "Paid" },
          });
          // Mock payments must never be treated as Nexi orders.
          expect(outcome.loadedMock).toEqual({
            orderId: syntheticMockOrderId,
            provider: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            link: null,
            passLink: null,
          });
          expect(outcome.loadedPassMock).toEqual({
            orderId: syntheticPassMockOrderId,
            provider: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            link: null,
            passLink: null,
          });
          expect(outcome.reservationOrders).toHaveLength(1);
          expect(outcome.reservationOrders[0]).toMatchObject({
            orderId: syntheticNexiOrderId,
            provider: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            link: { reservationId: previewReservationId },
            passLink: null,
          });
          expect(outcome.operations).toEqual({
            items: [],
            providerAvailable: false,
            truncated: false,
          });
          expect(outcome.operation).toEqual({
            operationId: NexiOperationIdSchema.make("synthetic-preview-op"),
            operation: null,
            providerAvailable: false,
            providerStatus: "unavailable",
            linkedReservationId: null,
            linkedPassId: null,
          });
        } finally {
          fetchSpy.mockRestore();
        }
      } finally {
        await testDatabase.pool.query(
          "delete from payment_attempts where order_id = $1",
          [previewPassId]
        );
        await testDatabase.pool.query(
          "delete from pass_purchases where id = $1",
          [previewPassId]
        );
        await testDatabase.pool.query("delete from orders where id = $1", [
          previewPassId,
        ]);
        await testDatabase.pool.query(
          "delete from customer_accounts where id = $1",
          [previewPassBuyerId]
        );
        await testDatabase.pool.query(
          "delete from workspace_reservations where id = $1",
          [previewReservationId]
        );
      }
    });

    test("an ordinary host reads the configured Nexi account per call and refuses missing settings", async () => {
      const ordinaryNexiOrderId = await insertOrder("ordinary-per-call", {
        attemptCreatedAt: "2001-11-04T10:00:00Z",
        providerOrderCreatedAt: "2001-11-04T10:00:00Z",
      });
      await insertOrder(
        "ordinary-per-call-mock",
        {
          attemptCreatedAt: "2001-11-05T10:00:00Z",
          providerOrderCreatedAt: "2001-11-05T10:00:00Z",
        },
        { provider: "mock" }
      );

      const requests: string[] = [];
      const syntheticFetch: typeof globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request =
            input instanceof Request ? input : new Request(input, init);
          requests.push(request.url);
          return Response.json({
            orders: [
              {
                order: {
                  orderId: ordinaryNexiOrderId,
                  amount: "5000",
                  currency: "CZK",
                },
                capturedAmount: "5000",
                lastOperationType: "CAPTURE",
                lastOperationTime: "2001-11-04T10:01:00.000Z",
              },
            ],
          });
        },
        { preconnect: globalThis.fetch.preconnect }
      );
      const fetchLayer = Layer.succeed(FetchHttpClient.Fetch, syntheticFetch);
      const config = observingConfig({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        NEXI_API_ORIGIN: "https://ordinary-nexi.example.test",
        NEXI_API_KEY: "synthetic-ordinary-key",
      });
      const listed = await Effect.flatMap(
        PaymentAdministrationService,
        (administration) =>
          administration.listOrders({
            fromTime: "2001-11-01T00:00:00Z",
            toTime: "2001-11-07T00:00:00Z",
          })
      ).pipe(
        Effect.provide(
          paymentAdministrationPerCall.pipe(
            Layer.provide(
              Layer.mergeAll(testDatabase.layer, config.layer, fetchLayer)
            )
          )
        ),
        Effect.runPromise
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]).toStartWith(
        "https://ordinary-nexi.example.test/api/phoenix-0.0/psp/api/v1/orders"
      );
      expect([...config.observedConfigKeys]).toContain("NEXI_API_ORIGIN");
      expect(listed).toMatchObject({
        providerAvailable: true,
        truncated: false,
        items: [
          {
            orderId: ordinaryNexiOrderId,
            providerAvailable: true,
            providerStatus: "available",
            link: { reservationId },
          },
        ],
      });

      const missingConfig = observingConfig({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      });
      const missingExit = await Effect.flatMap(
        PaymentAdministrationService,
        (administration) => administration.listOrders({})
      ).pipe(
        Effect.provide(
          paymentAdministrationPerCall.pipe(
            Layer.provide(
              Layer.mergeAll(
                testDatabase.layer,
                missingConfig.layer,
                fetchLayer
              )
            )
          )
        ),
        Effect.runPromiseExit
      );
      expect(Exit.isFailure(missingExit)).toBe(true);
    });
  }
);
