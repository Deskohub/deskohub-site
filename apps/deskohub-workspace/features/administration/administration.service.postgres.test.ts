import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { RestoredInvoicePlans } from "@deskohub/workspace-backend/features/accounting/backend/restored-invoice-plan";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { IgloohomeDeviceIdSchema } from "@deskohub/igloohome";
import {
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  NexiWebhookEventIdSchema,
} from "@deskohub/nexi";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  getAdministrationReservationProduct,
  getAdministrationReservationProductTitle,
} from "@deskohub/workspace-domain/features/administration/reservation-product";
import { getAdministrationReservationNote } from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";
import {
  contractWithdrawals,
  customerEvents,
  customerMarketingConsents,
  discountApplications,
  type FulfillmentState,
  fioPaymentSettlements,
  legalEvidenceEvents,
  orders,
  paymentAttempts,
  type ReservationState,
  reservationAccessGrants,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import { ReservationAuthorDirectory } from "@/features/account";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { FioPaymentSettlementRepository } from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import {
  checkoutSessionKeySchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { discountIdSchema } from "@/features/discounts/contracts";
import {
  type StoredWorkspaceReservationDetails,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type AdministrationCustomerExportInput,
  type AdministrationCustomerListInput,
  type AdministrationReservationExportInput,
  AdministrationService,
} from "./administration.service";
import { getAdministrationPaymentStatus } from "./formatters";
import { PaymentAdministrationServiceMock } from "./payment-administration.service.mock";
import { PostHogReservationHistory } from "./posthog-reservation-history";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const openSpaceDetails = {
  kind: "cowork",
  entryTier: "open-space",
  coffee: false,
} as const;

type DotyposServiceOverrides = NonNullable<
  Parameters<typeof DotyposServiceMock>[0]
>;

describe.skipIf(!testDatabase)(
  "AdministrationService on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const reservationIds: WorkspaceReservationId[] = [];
    const runId = crypto.randomUUID();
    const makeCustomerId = (role: string) =>
      DotyposCustomerIdSchema.make(`${role}-customer-${runId}`);
    const bookingId = (label: string) =>
      DotyposReservationIdSchema.make(`booking-${label}-${runId}`);
    const authorCustomerId = makeCustomerId("author");
    const accountIds: CustomerAccountId[] = [];

    afterAll(async () => {
      await testDatabase.pool.query(
        "delete from webhook_events where provider_event_id like $1",
        [`%-${runId}`]
      );
      await testDatabase.pool.query(
        "delete from discount_applications where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from legal_evidence_events where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from fio_payment_settlements where order_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from reservation_access_grants where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from workspace_reservations where id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from orders where kind = 'pass-purchase' and dotypos_customer_id like $1",
        [`%-customer-${runId}`]
      );
      await testDatabase.pool.query(
        "delete from customer_marketing_consents where dotypos_customer_id like $1",
        [`%-customer-${runId}`]
      );
      await testDatabase.pool.query(
        `delete from auth."user" where id = any($1)`,
        [accountIds]
      );
      await testDatabase.pool.query(
        "delete from customer_accounts where id = any($1)",
        [accountIds]
      );
    });

    const run = <A, E>(
      operation: (
        administration: typeof AdministrationService.Service
      ) => Effect.Effect<A, E>,
      {
        getReservation,
        getTables = () => Effect.succeed([]),
        invoiceRequestedAtPayment = false,
        listReservations = () => Effect.succeed([]),
      }: Pick<
        DotyposServiceOverrides,
        "getReservation" | "getTables" | "listReservations"
      > & {
        /** What the payment's sealed accounting record says. */
        readonly invoiceRequestedAtPayment?: boolean;
      } = {}
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* operation(yield* AdministrationService);
        }).pipe(
          Effect.provide(
            AdministrationService.Default.pipe(
              Layer.provide(
                // Its plan is read only when a restore would reissue an invoice.
                Layer.mock(RestoredInvoicePlans, {
                  isRequestedAtPayment: () =>
                    Effect.succeed(invoiceRequestedAtPayment),
                })
              ),
              Layer.provide(WorkspaceReservationRepository.Default),
              Layer.provide(
                Layer.mergeAll(
                  testDatabase.layer,
                  DotyposServiceMock({
                    getCustomer: () => Effect.succeed(Option.none()),
                    getCustomersByIds: (ids) =>
                      Effect.succeed(
                        ids?.includes(authorCustomerId)
                          ? [
                              {
                                id: authorCustomerId,
                                firstName: "Ada",
                                lastName: "Author",
                              },
                            ]
                          : []
                      ).pipe(
                        Effect.flatMap((records) =>
                          makeInMemoryDotypos({
                            customers: records,
                          }).service.getCustomersByIds(ids)
                        )
                      ),
                    ...(getReservation && { getReservation }),
                    getTables,
                    listReservations,
                    getReservationsByIds: (ids, options) =>
                      listReservations({ ...options, ids: [...ids] }).pipe(
                        Effect.flatMap((records) =>
                          makeInMemoryDotypos({
                            reservations: records,
                          }).service.getReservationsByIds(ids)
                        )
                      ),
                  }),
                  Layer.succeed(
                    PostHogReservationHistory,
                    PostHogReservationHistory.of({
                      load: () =>
                        Effect.succeed({ kind: "unavailable" } as const),
                    })
                  ),
                  PaymentAdministrationServiceMock({
                    loadReservationOrders: () => Effect.succeed([]),
                  }),
                  ReservationAuthorDirectory.Default.pipe(
                    Layer.provide(testDatabase.layer)
                  )
                )
              )
            )
          )
        )
      );

    const insertReservation = async ({
      customerId,
      details = openSpaceDetails,
      fulfillmentState,
      label,
      reservationState,
      updatedAt,
    }: {
      readonly customerId: DotyposCustomerId;
      readonly details?: StoredWorkspaceReservationDetails;
      readonly fulfillmentState: Exclude<FulfillmentState, "awaiting_delivery">;
      readonly label: string;
      readonly reservationState: ReservationState;
      readonly updatedAt?: Temporal.Instant;
    }) => {
      const { id } = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          stage: {
            reservation: reservationState,
            payment: "paid",
            fulfillment: fulfillmentState,
          },
          customer: customerId,
          details,
          overrides: {
            dotyposReservationId: bookingId(label),
            ...(updatedAt && { updatedAt }),
          },
        })
      );
      reservationIds.push(id);
      return id;
    };

    /** The booking `bookingId(label)` as Dotypos holds it. */
    const dotyposBooking = (label: string, status: "CANCELLED" | "CONFIRMED") =>
      Effect.succeedSome({
        customer: dotyposCustomerFixture(makeCustomerId(label)),
        reservation: {
          _branchId: DotyposBranchIdSchema.make("branch"),
          _cloudId: DotyposCloudIdSchema.make("cloud"),
          _customerId: makeCustomerId(label),
          id: bookingId(label),
          startDate: "2099-08-10T08:00:00Z",
          endDate: "2099-08-10T16:00:00Z",
          seats: "1",
          status,
        },
      });

    describe("successful reservations", () => {
      // A reservation succeeds once it is fulfilled and not cancelled. Every
      // other state below is unsuccessful, including fulfilled cancellations.
      const unsuccessfulStates = [
        ["cancelled", "fulfilled"],
        ["cancelling", "fulfilled"],
        ["cancellation_failed", "fulfilled"],
        ["confirmed", "failed"],
        ["confirmed", "processing"],
        ["confirmed", "not_started"],
        ["hold_expired", "not_started"],
      ] as const;
      const frequent = makeCustomerId("frequent");
      const mixed = makeCustomerId("mixed");
      const unsuccessful = makeCustomerId("unsuccessful");
      const seededCustomers = new Set<string>([frequent, mixed, unsuccessful]);
      const successfulIds = new Map<DotyposCustomerId, string[]>();
      const lastActivityAt = new Map<DotyposCustomerId, string>();

      /**
       * Seeds one customer's reservations. Their unsuccessful rows outnumber
       * the successful ones, so a plain row count would reverse the order.
       */
      const seedCustomer = async (
        customerId: DotyposCustomerId,
        successfulCount: number,
        unsuccessfulRows: readonly (readonly [
          ReservationState,
          Exclude<FulfillmentState, "awaiting_delivery">,
        ])[],
        latestActivity: Temporal.Instant
      ) => {
        lastActivityAt.set(customerId, latestActivity.toString());
        const ids: string[] = [];
        for (let index = 0; index < successfulCount; index += 1) {
          ids.push(
            await insertReservation({
              customerId,
              label: `${customerId}-successful-${index}`,
              reservationState: "confirmed",
              fulfillmentState: "fulfilled",
              updatedAt: latestActivity.subtract({ hours: index + 1 }),
            })
          );
        }
        successfulIds.set(customerId, ids.sort());
        for (const [
          index,
          [reservationState, fulfillmentState],
        ] of unsuccessfulRows.entries()) {
          await insertReservation({
            customerId,
            label: `${customerId}-${reservationState}-${fulfillmentState}`,
            reservationState,
            fulfillmentState,
            // The first unsuccessful row carries the customer's latest activity.
            updatedAt: latestActivity.subtract({ minutes: index }),
          });
        }
      };

      beforeAll(async () => {
        await seedCustomer(
          frequent,
          2,
          [["cancelled", "fulfilled"]],
          Temporal.Instant.from("2099-01-01T00:00:00Z")
        );
        await seedCustomer(
          mixed,
          1,
          unsuccessfulStates,
          Temporal.Instant.from("2099-01-03T00:00:00Z")
        );
        await seedCustomer(
          unsuccessful,
          0,
          unsuccessfulStates,
          Temporal.Instant.from("2099-01-02T00:00:00Z")
        );
      });

      /** Lists every customer page and keeps only this run's customers. */
      const listSeededCustomers = async (
        input: AdministrationCustomerListInput
      ) => {
        const items = [];
        for (let page = 1; ; page += 1) {
          const result = await run((administration) =>
            administration.listCustomers({ ...input, page })
          );
          items.push(
            ...result.items.filter(({ customerId }) =>
              seededCustomers.has(customerId)
            )
          );
          if (page >= result.pageCount) return items;
        }
      };

      test("counts and sorts customers by successful reservations only", async () => {
        const byReservations = await listSeededCustomers({
          sort: "reservations",
        });
        expect(
          byReservations.map(({ customerId, reservationCount }) => [
            customerId,
            reservationCount,
          ])
        ).toEqual([
          [frequent, 2],
          [mixed, 1],
          [unsuccessful, 0],
        ]);

        const ascending = await listSeededCustomers({
          sort: "reservations",
          direction: "asc",
        });
        expect(ascending.map(({ customerId }) => customerId)).toEqual([
          unsuccessful,
          mixed,
          frequent,
        ]);

        const byActivity = await listSeededCustomers({});
        expect(
          byActivity.map(({ customerId, lastActivityAt }) => [
            customerId,
            lastActivityAt,
          ])
        ).toEqual(
          [mixed, unsuccessful, frequent].map((customerId) => [
            customerId,
            lastActivityAt.get(customerId),
          ])
        );
      });

      test("counts only successful reservations in customer stats but lists every reservation", async () => {
        for (const [customerId, reservationCount, historyLength] of [
          [frequent, 2, 3],
          [mixed, 1, 1 + unsuccessfulStates.length],
          [unsuccessful, 0, unsuccessfulStates.length],
        ] as const) {
          const activity = await run((administration) =>
            administration.loadCustomerActivity(customerId)
          );
          expect(activity.stats.reservationCount).toBe(reservationCount);
          expect(activity.reservations).toHaveLength(historyLength);
        }
      });

      test("filters the Complete status to successful reservations", async () => {
        for (const customerId of [frequent, mixed, unsuccessful]) {
          const complete = await run((administration) =>
            administration.listReservations({
              customerId,
              status: "complete",
            })
          );
          expect(complete.total).toBe(
            successfulIds.get(customerId)?.length ?? 0
          );
          expect(complete.items.map(({ id }) => id).sort()).toEqual(
            successfulIds.get(customerId) ?? []
          );
        }
      });
    });

    test.each(["cowork", "table"] as const)(
      "counts only the amount kept after refunds for a %s customer",
      async (kind) => {
        const customerId = makeCustomerId(`revenue-${kind}`);
        const details =
          kind === "table"
            ? { kind, seats: 4, durationMinutes: 60 }
            : openSpaceDetails;
        const product =
          kind === "table" ? { kind } : { kind, tier: "open-space" };
        const payments = [
          {
            label: "refunded",
            amountValue: 39_000,
            refundedAmountValue: 39_000,
          },
          {
            label: "partial",
            amountValue: 45_000,
            refundedAmountValue: 15_000,
          },
          { label: "kept", amountValue: 35_000, refundedAmountValue: null },
        ] as const;
        for (const { label, amountValue, refundedAmountValue } of payments) {
          const reservationId = await insertReservation({
            customerId,
            details,
            label: `revenue-${kind}-${label}`,
            reservationState: "confirmed",
            fulfillmentState: "fulfilled",
          });
          const id = `revenue-${kind}-${label}-${runId}`;
          await Effect.runPromise(
            testDatabase.db.insert(paymentAttempts).values({
              id: paymentAttemptIdSchema.make(`attempt-${id}`),
              workspaceReservationId: reservationId,
              provider: "nexi",
              providerOrderId: NexiOrderIdSchema.make(`order-${id}`),
              state: "paid",
              amountValue,
              amountExponent: 2,
              currency: "CZK",
              ...(refundedAmountValue === null
                ? { refundState: "not_required" }
                : {
                    refundState: "refunded",
                    refundedAmountValue,
                    refundedAt: Temporal.Instant.from("2026-10-11T12:00:00Z"),
                  }),
            })
          );
        }

        const activity = await run((administration) =>
          administration.loadCustomerActivity(customerId)
        );

        expect(activity.reservations).toHaveLength(3);
        expect(activity.stats.reservationCount).toBe(3);
        expect(activity.stats.revenue).toEqual([
          { value: 65_000, exponent: 2, currency: "CZK" },
        ]);
        // The Admin UI names products from these codes in the operator's language.
        expect(activity.stats.favoriteReservationProduct).toEqual(product);
        expect(
          activity.transactions.map(({ reservation }) => reservation.product)
        ).toEqual(payments.map(() => product));
      }
    );

    describe("customer list filters", () => {
      const range = { from: "2026-10-01", to: "2026-10-31" } as const;
      const booking = (label: string) => ({
        _branchId: "branch",
        _cloudId: "cloud",
        _customerId: "dotypos-customer",
        endDate: "2026-10-10T10:00:00Z",
        id: bookingId(label),
        seats: "1",
        startDate: "2026-10-10T08:00:00Z",
        status: "CONFIRMED" as const,
      });
      const twice = makeCustomerId("filter-twice");
      const unsuccessfulInRange = makeCustomerId("filter-unsuccessful");
      const outOfRange = makeCustomerId("filter-out-of-range");
      const withdrawn = makeCustomerId("filter-withdrawn");
      const never = makeCustomerId("filter-never");
      const seededCustomers = new Set<string>([
        twice,
        unsuccessfulInRange,
        outOfRange,
        withdrawn,
        never,
      ]);
      const inRangeLabels: string[] = [];
      const withdrawnLatestActivity = Temporal.Instant.from(
        "2098-06-01T00:00:00Z"
      );

      const seed = async ({
        customerId,
        fulfillmentState = "fulfilled",
        inRange,
        label,
        reservationState = "confirmed",
        updatedAt,
      }: {
        readonly customerId: DotyposCustomerId;
        readonly fulfillmentState?: Exclude<
          FulfillmentState,
          "awaiting_delivery"
        >;
        readonly inRange: boolean;
        readonly label: string;
        readonly reservationState?: ReservationState;
        readonly updatedAt?: Temporal.Instant;
      }) => {
        await insertReservation({
          customerId,
          fulfillmentState,
          label,
          reservationState,
          updatedAt,
        });
        if (inRange) inRangeLabels.push(label);
      };

      const grantConsent = (
        dotyposCustomerId: DotyposCustomerId,
        withdrawnAt?: Temporal.Instant
      ) =>
        Effect.runPromise(
          testDatabase.db.insert(customerMarketingConsents).values({
            dotyposCustomerId,
            documentHash: "hash",
            locale: "cs-CZ",
            grantedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
            ...(withdrawnAt && { withdrawnAt }),
          })
        );

      beforeAll(async () => {
        await seed({ customerId: twice, inRange: true, label: "twice-1" });
        await seed({ customerId: twice, inRange: true, label: "twice-2" });
        await grantConsent(twice);
        // Its only booking in the range was cancelled.
        await seed({
          customerId: unsuccessfulInRange,
          fulfillmentState: "fulfilled",
          inRange: true,
          label: "unsuccessful-cancelled",
          reservationState: "cancelled",
        });
        await seed({
          customerId: unsuccessfulInRange,
          inRange: false,
          label: "unsuccessful-elsewhere",
        });
        await grantConsent(
          unsuccessfulInRange,
          Temporal.Instant.from("2026-02-01T00:00:00Z")
        );
        await seed({
          customerId: outOfRange,
          inRange: false,
          label: "out-of-range",
        });
        await seed({
          customerId: withdrawn,
          inRange: true,
          label: "withdrawn-in-range",
        });
        // Outside the range, but still part of the customer's aggregates.
        await seed({
          customerId: withdrawn,
          inRange: false,
          label: "withdrawn-elsewhere",
          updatedAt: withdrawnLatestActivity,
        });
        await grantConsent(
          withdrawn,
          Temporal.Instant.from("2026-03-01T00:00:00Z")
        );
        await seed({ customerId: never, inRange: true, label: "absent" });
      });

      const listInRange = (
        input: AdministrationCustomerListInput,
        bookings = inRangeLabels.map(booking)
      ) =>
        run((administration) => administration.listCustomers(input), {
          listReservations: () => Effect.succeed(bookings),
          getReservationsByIds: (ids) =>
            Effect.succeed(bookings).pipe(
              Effect.flatMap((records) =>
                makeInMemoryDotypos({
                  reservations: records,
                }).service.getReservationsByIds(ids)
              )
            ),
        });

      /** Lists every customer page and keeps only this suite's customers. */
      const listSeeded = async (input: AdministrationCustomerListInput) => {
        const items = [];
        for (let page = 1; ; page += 1) {
          const result = await run((administration) =>
            administration.listCustomers({ ...input, page })
          );
          items.push(
            ...result.items.filter(({ customerId }) =>
              seededCustomers.has(customerId)
            )
          );
          if (page >= result.pageCount) return items;
        }
      };

      test("keeps customers with a successful reservation starting in the range, once each", async () => {
        const listInputs: unknown[] = [];
        const result = await run(
          (administration) => administration.listCustomers(range),
          {
            listReservations: (input) =>
              Effect.sync(() => {
                listInputs.push(input);
                return inRangeLabels.map(booking);
              }),
            getReservationsByIds: (ids, readOptions) => {
              const input = { ...readOptions, ids: [...ids] };
              return Effect.sync(() => {
                listInputs.push(input);
                return inRangeLabels.map(booking);
              }).pipe(
                Effect.flatMap((records) =>
                  makeInMemoryDotypos({
                    reservations: records,
                  }).service.getReservationsByIds(ids)
                )
              );
            },
          }
        );

        expect(listInputs).toEqual([
          {
            order: "startDateAscending",
            // Early setup holds a midnight booking from the date before.
            startsAtOrAfter: "2026-09-30T21:45:00Z",
            startsBefore: "2026-10-31T23:00:00Z",
          },
        ]);
        expect(result.dateFilterUnavailable).toBe(false);
        expect(result.total).toBe(3);
        expect(result.pageCount).toBe(1);
        expect(result.items.map(({ customerId }) => customerId).sort()).toEqual(
          [never, twice, withdrawn].sort()
        );
        // The range decides membership; the aggregates keep full history.
        const withdrawnItem = result.items.find(
          ({ customerId }) => customerId === withdrawn
        );
        expect(withdrawnItem?.reservationCount).toBe(2);
        expect(withdrawnItem?.lastActivityAt).toBe(
          withdrawnLatestActivity.toString()
        );
        expect(
          result.items.find(({ customerId }) => customerId === twice)
            ?.reservationCount
        ).toBe(2);
      });

      test("normalizes a reversed range", async () => {
        const result = await listInRange({ from: range.to, to: range.from });
        expect(result.total).toBe(3);
      });

      test("counts only bookings successful in Deskohub and not cancelled in Dotypos", async () => {
        const dotyposCancelled = makeCustomerId("filter-dotypos-cancelled");
        // Deskohub records it as fulfilled, whatever Dotypos reports.
        await insertReservation({
          customerId: dotyposCancelled,
          fulfillmentState: "fulfilled",
          label: "dotypos-cancelled",
          reservationState: "confirmed",
        });
        const bookings = (status: "CANCELLED" | "CONFIRMED" | "NEW") =>
          [...inRangeLabels, "dotypos-cancelled"].map((label) => ({
            ...booking(label),
            ...((label === "dotypos-cancelled" || label === "twice-1") && {
              status,
            }),
          }));
        const customerIds = (items: readonly { customerId: string }[]) =>
          items.map(({ customerId }) => customerId).sort();

        const cancelled = await listInRange(range, bookings("CANCELLED"));
        // `twice` still has a booking Dotypos kept; the locally cancelled
        // booking of `unsuccessfulInRange` never counts.
        expect(customerIds(cancelled.items)).toEqual(
          [never, twice, withdrawn].sort()
        );
        expect(cancelled.total).toBe(3);
        expect(
          customerIds(
            await run(
              (administration) => administration.exportCustomers(range),
              {
                listReservations: () => Effect.succeed(bookings("CANCELLED")),
                getReservationsByIds: (ids) =>
                  Effect.succeed(bookings("CANCELLED")).pipe(
                    Effect.flatMap((records) =>
                      makeInMemoryDotypos({
                        reservations: records,
                      }).service.getReservationsByIds(ids)
                    )
                  ),
              }
            )
          )
        ).toEqual(customerIds(cancelled.items));

        for (const status of ["CONFIRMED", "NEW"] as const) {
          const kept = await listInRange(range, bookings(status));
          expect(customerIds(kept.items)).toEqual(
            [dotyposCancelled, never, twice, withdrawn].sort()
          );
          expect(kept.total).toBe(4);
        }
      });

      test("filters by a range holding more bookings than Postgres's parameter limit", async () => {
        const bookings = [
          ...Array.from({ length: 70_000 }, (_, index) =>
            booking(`filter-unlinked-${index}`)
          ),
          ...inRangeLabels.map(booking),
        ];
        const result = await listInRange(range, bookings);
        expect(result.total).toBe(3);
        expect(result.items.map(({ customerId }) => customerId).sort()).toEqual(
          [never, twice, withdrawn].sort()
        );
      });

      test("filters by current marketing consent and projects it", async () => {
        const states = async (
          marketingConsent?: AdministrationCustomerListInput["marketingConsent"]
        ) =>
          (await listSeeded({ marketingConsent }))
            .map(({ customerId, marketingConsent }) => [
              customerId,
              marketingConsent,
            ])
            .sort();

        expect(await states("active")).toEqual([[twice, "active"]]);
        expect(await states("withdrawn")).toEqual(
          [
            [unsuccessfulInRange, "withdrawn"],
            [withdrawn, "withdrawn"],
          ].sort()
        );
        expect(await states("absent")).toEqual(
          [
            [never, "absent"],
            [outOfRange, "absent"],
          ].sort()
        );
        expect(await states()).toEqual(
          [
            [never, "absent"],
            [outOfRange, "absent"],
            [twice, "active"],
            [unsuccessfulInRange, "withdrawn"],
            [withdrawn, "withdrawn"],
          ].sort()
        );
      });

      test("combines the date range with the consent filter", async () => {
        for (const [marketingConsent, expected] of [
          ["active", twice],
          ["withdrawn", withdrawn],
          ["absent", never],
        ] as const) {
          const result = await listInRange({ ...range, marketingConsent });
          expect(result.total).toBe(1);
          expect(result.items.map(({ customerId }) => customerId)).toEqual([
            expected,
          ]);
        }
      });

      test("selects no customers when Dotypos can't answer the range", async () => {
        const result = await run(
          (administration) =>
            administration.listCustomers({
              ...range,
              marketingConsent: "absent",
            }),
          {
            listReservations: () =>
              Effect.fail(
                new DotyposUnavailable({
                  operation: "listReservations",
                  reason: "server",
                })
              ),
            getReservationsByIds: (ids) =>
              Effect.fail(
                new DotyposUnavailable({
                  operation: "listReservations",
                  reason: "server",
                })
              ).pipe(
                Effect.flatMap((records) =>
                  makeInMemoryDotypos({
                    reservations: records,
                  }).service.getReservationsByIds(ids)
                )
              ),
          }
        );
        expect(result).toEqual({
          dateFilterUnavailable: true,
          items: [],
          page: 1,
          pageCount: 1,
          total: 0,
        });
      });

      describe("export", () => {
        const exportInRange = (
          input: AdministrationCustomerExportInput,
          bookings = inRangeLabels.map(booking)
        ) =>
          run((administration) => administration.exportCustomers(input), {
            listReservations: () => Effect.succeed(bookings),
            getReservationsByIds: (ids) =>
              Effect.succeed(bookings).pipe(
                Effect.flatMap((records) =>
                  makeInMemoryDotypos({
                    reservations: records,
                  }).service.getReservationsByIds(ids)
                )
              ),
          });

        test("exports the customers the list shows under each filter", async () => {
          for (const marketingConsent of [
            undefined,
            "active",
            "withdrawn",
            "absent",
          ] as const) {
            const exported = await run((administration) =>
              administration.exportCustomers({ marketingConsent })
            );
            expect(
              exported.filter(({ customerId }) =>
                seededCustomers.has(customerId)
              )
            ).toEqual(await listSeeded({ marketingConsent }));

            const exportedInRange = await exportInRange({
              ...range,
              marketingConsent,
            });
            expect(exportedInRange).toEqual(
              (await listInRange({ ...range, marketingConsent })).items
            );
          }
        });

        test("fails instead of exporting no customers when Dotypos can't answer the range", async () => {
          const failure = await run(
            (administration) =>
              administration.exportCustomers(range).pipe(Effect.flip),
            {
              listReservations: () =>
                Effect.fail(
                  new DotyposUnavailable({
                    operation: "listReservations",
                    reason: "server",
                  })
                ),
              getReservationsByIds: (ids) =>
                Effect.fail(
                  new DotyposUnavailable({
                    operation: "listReservations",
                    reason: "server",
                  })
                ).pipe(
                  Effect.flatMap((records) =>
                    makeInMemoryDotypos({
                      reservations: records,
                    }).service.getReservationsByIds(ids)
                  )
                ),
            }
          );
          expect(failure).toMatchObject({
            _tag: "AdministrationListSourceUnavailableError",
            source: "booking-dates",
          });
        });
      });

      test("doesn't read Dotypos without a range", async () => {
        const result = await run(
          (administration) =>
            administration.listCustomers({ marketingConsent: "active" }),
          {
            listReservations: () =>
              Effect.die(new Error("Dotypos must not be read")),
            getReservationsByIds: (ids) =>
              Effect.die(new Error("Dotypos must not be read")).pipe(
                Effect.flatMap((records) =>
                  makeInMemoryDotypos({
                    reservations: records,
                  }).service.getReservationsByIds(ids)
                )
              ),
          }
        );
        expect(result.dateFilterUnavailable).toBe(false);
      });

      describe("pass buyers", () => {
        const passOnly = makeCustomerId("pass-only");
        const booked = makeCustomerId("pass-booked");
        const unpaid = makeCustomerId("pass-unpaid");
        const complimentary = makeCustomerId("pass-complimentary");
        const passCustomers = new Set<string>([
          passOnly,
          booked,
          unpaid,
          complimentary,
        ]);
        const firstPaidAt = Temporal.Instant.from("2096-01-01T00:00:00Z");
        const lastPaidAt = Temporal.Instant.from("2096-03-01T00:00:00Z");
        const bookedAt = Temporal.Instant.from("2096-02-01T00:00:00Z");

        const passOrder = (
          dotyposCustomerId: DotyposCustomerId,
          payment: Pick<
            typeof orders.$inferInsert,
            "paidAt" | "paymentState"
          > = { paymentState: "paid", paidAt: firstPaidAt }
        ): typeof orders.$inferInsert => ({
          kind: "pass-purchase",
          dotyposCustomerId,
          fulfillmentState: "not_started",
          ...payment,
        });

        beforeAll(async () => {
          await Effect.runPromise(
            testDatabase.db.insert(orders).values([
              passOrder(passOnly),
              passOrder(passOnly, {
                paymentState: "paid",
                paidAt: lastPaidAt,
              }),
              passOrder(booked),
              passOrder(complimentary, { paymentState: "complimentary" }),
              ...(
                [
                  "not_started",
                  "pending",
                  "failed",
                  "cancelled",
                  "expired",
                ] as const
              ).map((paymentState) => passOrder(unpaid, { paymentState })),
            ])
          );
          await insertReservation({
            customerId: booked,
            fulfillmentState: "fulfilled",
            label: "pass-booked",
            reservationState: "confirmed",
            updatedAt: bookedAt,
          });
          await grantConsent(passOnly);
        });

        const listAll = async (input: AdministrationCustomerListInput) => {
          const pages = [];
          for (let page = 1; ; page += 1) {
            const result = await run((administration) =>
              administration.listCustomers({ ...input, page })
            );
            pages.push(result);
            if (page >= result.pageCount) return pages;
          }
        };

        const summarize = (
          items: readonly {
            readonly customerId: string;
            readonly lastActivityAt: string;
            readonly marketingConsent: string;
            readonly reservationCount: number;
          }[]
        ) =>
          items.flatMap(
            ({
              customerId,
              lastActivityAt,
              marketingConsent,
              reservationCount,
            }) =>
              passCustomers.has(customerId)
                ? [
                    {
                      customerId,
                      lastActivityAt,
                      marketingConsent,
                      reservationCount,
                    },
                  ]
                : []
          );

        const passOnlySummary = {
          customerId: passOnly,
          lastActivityAt: lastPaidAt.toString(),
          marketingConsent: "active",
          reservationCount: 0,
        };
        const bookedSummary = {
          customerId: booked,
          lastActivityAt: bookedAt.toString(),
          marketingConsent: "absent",
          reservationCount: 1,
        };

        test("lists and exports everyone who paid for a pass, once each and counted", async () => {
          const pages = await listAll({});
          const items = pages.flatMap((page) => page.items);
          expect(summarize(items)).toEqual([passOnlySummary, bookedSummary]);
          expect(pages.map(({ total }) => total)).toEqual(
            pages.map(() => items.length)
          );
          expect(
            summarize(
              await run((administration) => administration.exportCustomers({}))
            )
          ).toEqual([passOnlySummary, bookedSummary]);
        });

        test("dates a customer's last activity by a pass bought after their last booking", async () => {
          const returning = makeCustomerId("pass-returning");
          await insertReservation({
            customerId: returning,
            fulfillmentState: "fulfilled",
            label: "pass-returning",
            reservationState: "confirmed",
            updatedAt: firstPaidAt,
          });
          await Effect.runPromise(
            testDatabase.db.insert(orders).values(
              passOrder(returning, {
                paymentState: "paid",
                paidAt: lastPaidAt,
              })
            )
          );
          const exported = await run((administration) =>
            administration.exportCustomers({})
          );
          expect(
            exported.find(({ customerId }) => customerId === returning)
          ).toMatchObject({
            lastActivityAt: lastPaidAt.toString(),
            reservationCount: 1,
          });
        });

        test("dates an unpaid booking that can't be cancelled by its deadline, not by its retries", async () => {
          const stuck = makeCustomerId("pass-stuck");
          const { id } = await Effect.runPromise(
            workspaceFixtures(testDatabase.db).reservation({
              stage: { reservation: "cancellation_failed" },
              customer: stuck,
              overrides: {
                reservationHoldExpiresAt: firstPaidAt,
                updatedAt: lastPaidAt,
              },
            })
          );
          reservationIds.push(id);

          const exported = await run((administration) =>
            administration.exportCustomers({})
          );

          expect(
            exported.find(({ customerId }) => customerId === stuck)
          ).toMatchObject({ lastActivityAt: firstPaidAt.toString() });
        });

        test("filters pass buyers by their marketing consent", async () => {
          for (const [marketingConsent, expected] of [
            ["active", [passOnlySummary]],
            ["withdrawn", []],
            ["absent", [bookedSummary]],
          ] as const) {
            const pages = await listAll({ marketingConsent });
            expect(summarize(pages.flatMap(({ items }) => items))).toEqual([
              ...expected,
            ]);
            expect(
              summarize(
                await run((administration) =>
                  administration.exportCustomers({ marketingConsent })
                )
              )
            ).toEqual([...expected]);
          }
        });

        test("a booking-date range keeps only the pass buyers who booked in it", async () => {
          const result = await listInRange(range, [booking("pass-booked")]);
          expect(result.total).toBe(1);
          expect(summarize(result.items)).toEqual([bookedSummary]);
        });
      });

      describe("paging", () => {
        // More customers than one page holds, each with a successful booking
        // in the range and 1–3 successful reservations in total.
        const pagedCustomers = Array.from({ length: 26 }, (_, index) => ({
          customerId: makeCustomerId(
            `filter-page-${String(index).padStart(2, "0")}`
          ),
          reservationCount: 1 + (index % 3),
          lastActivityAt: Temporal.Instant.from("2097-01-01T00:00:00Z").add({
            hours: (index * 7) % 26,
          }),
        }));
        const pagedLabels: string[] = [];

        beforeAll(async () => {
          for (const customer of pagedCustomers) {
            for (let index = 0; index < customer.reservationCount; index += 1) {
              const label = `${customer.customerId}-${index}`;
              await insertReservation({
                customerId: customer.customerId,
                fulfillmentState: "fulfilled",
                label,
                reservationState: "confirmed",
                updatedAt: customer.lastActivityAt.subtract({ minutes: index }),
              });
              if (index === 0) pagedLabels.push(label);
            }
          }
        });

        const listAllPages = async (input: AdministrationCustomerListInput) => {
          const pages = [];
          for (let page = 1; ; page += 1) {
            const result = await listInRange(
              { ...range, ...input, page },
              pagedLabels.map(booking)
            );
            pages.push(result);
            if (page >= result.pageCount) return pages;
          }
        };

        test("counts, pages and sorts the filtered set", async () => {
          const byCustomerId = (
            left: (typeof pagedCustomers)[number],
            right: (typeof pagedCustomers)[number]
          ) => left.customerId.localeCompare(right.customerId);
          for (const [input, expected] of [
            [
              {},
              pagedCustomers.toSorted(
                (left, right) =>
                  Temporal.Instant.compare(
                    right.lastActivityAt,
                    left.lastActivityAt
                  ) || byCustomerId(left, right)
              ),
            ],
            [
              { sort: "reservations", direction: "asc" },
              pagedCustomers.toSorted(
                (left, right) =>
                  left.reservationCount - right.reservationCount ||
                  byCustomerId(left, right)
              ),
            ],
            [
              { sort: "reservations", direction: "desc" },
              pagedCustomers.toSorted(
                (left, right) =>
                  right.reservationCount - left.reservationCount ||
                  byCustomerId(left, right)
              ),
            ],
          ] as const) {
            const pages = await listAllPages(input);
            expect(
              pages.map(({ total, pageCount }) => [total, pageCount])
            ).toEqual([
              [26, 2],
              [26, 2],
            ]);
            expect(pages.map(({ items }) => items.length)).toEqual([24, 2]);
            expect(
              pages.flatMap(({ items }) =>
                items.map(({ customerId, reservationCount }) => [
                  customerId,
                  reservationCount,
                ])
              )
            ).toEqual(
              expected.map(({ customerId, reservationCount }) => [
                customerId,
                reservationCount,
              ])
            );
          }
        });

        test("exports every customer of the filtered set in list order, without pages", async () => {
          for (const input of [
            {},
            { sort: "reservations", direction: "asc" },
            { sort: "activity", direction: "asc" },
          ] as const) {
            const pages = await listAllPages(input);
            const exported = await run(
              (administration) =>
                administration.exportCustomers({ ...range, ...input }),
              {
                listReservations: () =>
                  Effect.succeed(pagedLabels.map(booking)),
                getReservationsByIds: (ids) =>
                  Effect.succeed(pagedLabels.map(booking)).pipe(
                    Effect.flatMap((records) =>
                      makeInMemoryDotypos({
                        reservations: records,
                      }).service.getReservationsByIds(ids)
                    )
                  ),
              }
            );
            expect(exported).toHaveLength(26);
            expect(exported).toEqual(pages.flatMap(({ items }) => items));
          }
        });
      });
    });

    describe("refund attention", () => {
      const customerId = makeCustomerId("refund");

      /** Inserts a paid, cancelled checkout with one attempt per refund state. */
      const insertPaidCheckout = async (
        label: string,
        refundStates: readonly ("not_required" | "required" | "refunded")[],
        checkoutCustomerId = customerId
      ) => {
        const reservationId = await insertReservation({
          customerId: checkoutCustomerId,
          label: `refund-${label}`,
          reservationState: "cancelled",
          fulfillmentState: "not_started",
        });
        const id = `${label}-${runId}`;
        for (const [index, refundState] of refundStates.entries()) {
          await Effect.runPromise(
            testDatabase.db.insert(paymentAttempts).values({
              id: paymentAttemptIdSchema.make(`attempt-${index}-${id}`),
              workspaceReservationId: reservationId,
              provider: "nexi",
              providerOrderId: NexiOrderIdSchema.make(`order-${index}-${id}`),
              state: "paid",
              refundState,
              ...(refundState === "refunded" && {
                refundedAmountValue: 29_000,
                refundedAt: Temporal.Instant.from("2026-10-05T08:30:00Z"),
              }),
              amountValue: 29_000,
              amountExponent: 2,
              currency: "CZK",
              // Later attempts are newer, so the last one is the latest payment.
              createdAt: Temporal.Now.instant().add({ seconds: index }),
            })
          );
        }
        return reservationId;
      };

      test("clears recorded Fio refunds and keeps a separate Nexi refund visible", async () => {
        const countRefunds = () =>
          run((administration) =>
            administration.countReservationsNeedingRefund()
          );
        const before = await countRefunds();
        const fioCustomerId = makeCustomerId("fio-refund");
        const fioOnly = await insertPaidCheckout("fio-only", [], fioCustomerId);
        const mixed = await insertPaidCheckout(
          "mixed-fio-nexi",
          ["required"],
          fioCustomerId
        );
        const submittedAt = Temporal.Now.instant().add({ minutes: 1 });

        await Effect.runPromise(
          Effect.gen(function* () {
            const { db } = testDatabase;
            for (const reservationId of [fioOnly, mixed]) {
              const orderId = standaloneReservationOrderId(reservationId);
              const paymentAttemptId = paymentAttemptIdSchema.make(
                `fio-${reservationId}`
              );
              yield* db.insert(paymentAttempts).values({
                id: paymentAttemptId,
                orderId,
                workspaceReservationId: reservationId,
                provider: "fio",
                providerOrderId: reservationId,
                state: "paid",
                // Late recovery records this flag on the attempt as well as
                // opening the movement-specific Fio refund work.
                refundState: "required",
                lastProviderOperationId: reservationId,
                refundTargetValue: reservationId === fioOnly ? 12_500 : null,
                amountValue: 29_000,
                amountExponent: 2,
                currency: "CZK",
                createdAt: submittedAt,
              });
              yield* db.insert(fioPaymentSettlements).values({
                orderId,
                paymentAttemptId,
                accountKey: "synthetic-fio-refund-account",
                movementId: reservationId,
                variableSymbol: "984201",
                amountValue: 29_000,
                currency: "CZK",
                bookingDate: "2026-10-05",
                observedAt: submittedAt,
                disposition: "refund_required",
              });
            }

            const fioOrderId = standaloneReservationOrderId(fioOnly);
            const duplicateMovementId = `duplicate-${fioOnly}`;
            yield* db.insert(fioPaymentSettlements).values({
              orderId: fioOrderId,
              paymentAttemptId: paymentAttemptIdSchema.make(`fio-${fioOnly}`),
              accountKey: "synthetic-fio-refund-account",
              movementId: duplicateMovementId,
              variableSymbol: "984201",
              amountValue: 29_000,
              currency: "CZK",
              bookingDate: "2026-10-05",
              observedAt: submittedAt,
              disposition: "refund_required",
            });

            const settlements = yield* FioPaymentSettlementRepository;
            // A pre-existing mismatch on the paid attempt owes the full
            // receipt. Recording it must leave the winner's partial target intact.
            const [mismatch] = yield* db
              .insert(fioPaymentSettlements)
              .values({
                orderId: fioOrderId,
                paymentAttemptId: paymentAttemptIdSchema.make(`fio-${fioOnly}`),
                accountKey: "synthetic-fio-refund-account",
                movementId: `overpaid-${fioOnly}`,
                variableSymbol: "984201",
                amountValue: 30_000,
                currency: "CZK",
                bookingDate: "2026-10-05",
                observedAt: submittedAt,
                disposition: "discrepancy",
                discrepancyReason: "amount_mismatch",
              })
              .returning();
            if (!mismatch) throw new Error("Missing Fio mismatch fixture");
            const queue = yield* settlements.listForStaff({
              kind: "refund_required",
            });
            expect(queue.find((row) => row.id === mismatch.id)).toMatchObject({
              amountValue: 30_000,
              refundTargetValue: null,
              discrepancyReason: "amount_mismatch",
            });
            yield* settlements.markManualRefunded(mismatch.id, submittedAt);
            const pending = yield* settlements.listForStaff({
              kind: "refund_required",
            });
            expect(pending.map(({ orderId }) => orderId).sort()).toEqual(
              [
                fioOrderId,
                fioOrderId,
                standaloneReservationOrderId(mixed),
              ].sort()
            );
            for (const rows of [
              pending,
              yield* settlements.listForOrder(fioOrderId),
            ]) {
              expect(
                rows.find(({ movementId }) => movementId === fioOnly)
              ).toMatchObject({
                amountValue: 29_000,
                refundTargetValue: 12_500,
              });
              expect(
                rows.find(
                  ({ movementId }) => movementId === duplicateMovementId
                )
              ).toMatchObject({ amountValue: 29_000, refundTargetValue: null });
            }
            for (const row of pending) {
              const completion = yield* settlements.markManualRefunded(
                row.id,
                submittedAt
              );
              expect(completion?.disposition).toBe("refunded");
            }
            expect(
              yield* settlements.listForStaff({ kind: "refund_required" })
            ).toEqual([]);
          }).pipe(
            Effect.provide(FioPaymentSettlementRepository.Default),
            Effect.provide(testDatabase.layer)
          )
        );

        expect((await countRefunds()) - before).toBe(1);
        const listed = await run((administration) =>
          administration.listReservations({
            customerId: fioCustomerId,
            status: "needs_refund",
          })
        );
        expect(listed.items.map(({ id }) => id)).toContain(mixed);
        expect(listed.items.map(({ id }) => id)).not.toContain(fioOnly);

        const [fioDetail, mixedDetail] = await Promise.all(
          [fioOnly, mixed].map((id) =>
            run((administration) => administration.loadReservation(id), {
              getReservation: () => Effect.succeed(Option.none()),
            })
          )
        );
        expect(fioDetail?.reservation.statusNote).not.toBe("Needs refund");
        expect(mixedDetail?.reservation.statusNote).toBe("Needs refund");
        const latest = mixedDetail?.reservation.latestPayment;
        expect(latest?.provider).toBe("fio");
        expect(
          latest && getAdministrationPaymentStatus(latest, "en-US").needsRefund
        ).toBe(false);
        expect(
          mixedDetail?.paymentAttempts.some(
            (attempt) =>
              attempt.provider === "nexi" &&
              getAdministrationPaymentStatus(attempt, "en-US").needsRefund
          )
        ).toBe(true);
      });

      test("reports the refund of a QR transfer its unpaid payment doesn't carry", async () => {
        const qrCustomerId = makeCustomerId("fio-mismatch");
        const reservationId = await insertPaidCheckout(
          "fio-mismatch",
          [],
          qrCustomerId
        );
        const orderId = standaloneReservationOrderId(reservationId);
        const paymentAttemptId = paymentAttemptIdSchema.make(
          `fio-${reservationId}`
        );
        const observedAt = Temporal.Instant.from("2026-10-05T08:00:00Z");
        const refundedAt = Temporal.Instant.from("2026-10-06T08:00:00Z");
        const shortfall = {
          orderId,
          paymentAttemptId,
          accountKey: "synthetic-fio-refund-account",
          variableSymbol: "984202",
          currency: "CZK",
          bookingDate: "2026-10-05",
          observedAt,
          disposition: "discrepancy" as const,
          discrepancyReason: "amount_mismatch" as const,
        };
        const [short, over] = await Effect.runPromise(
          Effect.gen(function* () {
            const { db } = testDatabase;
            yield* db.insert(paymentAttempts).values({
              id: paymentAttemptId,
              orderId,
              workspaceReservationId: reservationId,
              provider: "fio",
              providerOrderId: reservationId,
              state: "expired",
              failureCode: "payment_expired",
              amountValue: 29_000,
              amountExponent: 2,
              currency: "CZK",
            });
            return yield* db
              .insert(fioPaymentSettlements)
              .values([
                {
                  ...shortfall,
                  movementId: `short-${reservationId}`,
                  amountValue: 28_000,
                },
                {
                  ...shortfall,
                  movementId: `over-${reservationId}`,
                  amountValue: 30_000,
                },
              ])
              .returning();
          })
        );
        const read = async () => {
          const detail = await run(
            (administration) => administration.loadReservation(reservationId),
            { getReservation: () => Effect.succeed(Option.none()) }
          );
          const { transactions } = await run((administration) =>
            administration.loadCustomerActivity(qrCustomerId)
          );
          const facts = [
            detail?.reservation.latestPayment,
            detail?.paymentAttempts[0],
            transactions[0]?.attempt,
          ].map((payment) => ({
            refundState: payment?.refundState,
            refundedAt: payment?.refundedAt,
          }));
          expect(facts[1]).toEqual(facts[0]);
          expect(facts[2]).toEqual(facts[0]);
          return { ...facts[0], note: detail?.reservation.statusNoteCode };
        };
        const record = (id: string | undefined) =>
          Effect.runPromise(
            Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
              settlements.markManualRefunded(id ?? "missing", refundedAt)
            ).pipe(
              Effect.provide(FioPaymentSettlementRepository.Default),
              Effect.provide(testDatabase.layer)
            )
          );

        const owed = {
          refundState: "required",
          refundedAt: null,
          note: "needs_refund",
        };
        expect(await read()).toEqual(owed);
        // One of two transfers returned still leaves the other.
        await record(short?.id);
        expect(await read()).toEqual(owed);
        await record(over?.id);
        expect(await read()).toEqual({
          refundState: "refunded",
          refundedAt: refundedAt.toString(),
          note: "refunded",
        });
      });

      test("counts and filters every reservation with a payment needing a refund", async () => {
        const before = await run((administration) =>
          administration.countReservationsNeedingRefund()
        );

        const refundedTwice = await insertPaidCheckout("twice", [
          "required",
          "required",
        ]);
        const olderAttemptRefund = await insertPaidCheckout("older", [
          "required",
          "not_required",
        ]);
        await insertPaidCheckout("settled", ["not_required"]);
        const refunded = await insertPaidCheckout("refunded", [
          "refunded",
          "not_required",
        ]);

        const after = await run((administration) =>
          administration.countReservationsNeedingRefund()
        );
        expect(after - before).toBe(2);

        const listed = await run((administration) =>
          administration.listReservations({
            customerId,
            status: "needs_refund",
          })
        );
        expect(listed.total).toBe(2);
        expect(listed.items.map(({ id }) => id).sort()).toEqual(
          [refundedTwice, olderAttemptRefund].sort()
        );
        for (const item of listed.items) {
          expect(item.statusNote).toBe("Needs refund");
        }

        const cancelled = await run((administration) =>
          administration.listReservations({
            customerId,
            status: "cancelled",
          })
        );
        expect(
          cancelled.items.find(({ id }) => id === refunded)?.statusNote
        ).toBe("Refunded");
      });
    });

    describe("customer withdrawals", () => {
      const customerId = makeCustomerId("withdrawal");
      const paidAt = Temporal.Instant.from("2026-11-18T12:01:00Z");

      /** A confirmed, fulfilled reservation the customer withdrew from. */
      const insertWithdrawn = async (
        label: string,
        withdrawal: Partial<typeof contractWithdrawals.$inferInsert> & {
          readonly paidAmountValue: number;
          readonly refundAmountValue: number;
        }
      ) => {
        const reservationId = await insertReservation({
          customerId,
          label: `withdrawal-${label}`,
          reservationState: "confirmed",
          fulfillmentState: "fulfilled",
        });
        const accountId = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).customerAccount()
        );
        accountIds.push(accountId);
        await Effect.runPromise(
          testDatabase.db.insert(contractWithdrawals).values({
            contractKind: "reservation",
            contractId: reservationId,
            customerAccountId: accountId,
            locale: "cs-CZ",
            contractLabel: `Office ${label}`,
            submittedAt: paidAt,
            periodEndsAt: paidAt.add({ hours: 24 * 14 }),
            amountExponent: 2,
            currency: "CZK",
            ...(withdrawal.refundAmountValue !== withdrawal.paidAmountValue && {
              refundUnit: "day" as const,
              refundUnstartedUnits: 1,
              refundTotalUnits: 4,
            }),
            ...withdrawal,
          })
        );
        return reservationId;
      };

      const listIds = async (
        status: "needs_attention" | "needs_refund" | undefined
      ) => {
        const listed = await run((administration) =>
          administration.listReservations({
            customerId,
            ...(status && { status }),
          })
        );
        return listed.items.map(({ id }) => id).sort();
      };

      test("lists refunds owed and failing settlements as needing attention, and shows each withdrawal", async () => {
        const owesRefund = await insertWithdrawn("owes", {
          paidAmountValue: 480_000,
          refundAmountValue: 120_000,
          receiptSentAt: paidAt,
          operatorNotifiedAt: paidAt,
        });
        const activePaymentAttemptId = paymentAttemptIdSchema.make(
          `attempt-partial-withdrawal-${runId}`
        );
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: activePaymentAttemptId,
            workspaceReservationId: owesRefund,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(`withdrawal-${runId}`),
            state: "paid",
            amountValue: 480_000,
            amountExponent: 2,
            currency: "CZK",
            refundState: "refunded",
            refundedAmountValue: 60_000,
            refundedAt: paidAt,
          })
        );
        await Effect.runPromise(
          testDatabase.db
            .update(workspaceReservations)
            .set({ activePaymentAttemptId })
            .where(eq(workspaceReservations.id, owesRefund))
        );
        const failingReceipt = await insertWithdrawn("failing", {
          paidAmountValue: 0,
          refundAmountValue: 0,
          receiptAttempts: 6,
          receiptFailureCode: "receipt_send_failed",
          receiptRetryAt: paidAt.add({ hours: 6 }),
          operatorNotifiedAt: paidAt,
          contractCancelledAt: paidAt,
        });
        const failingNotice = await insertWithdrawn("notice", {
          paidAmountValue: 0,
          refundAmountValue: 0,
          receiptSentAt: paidAt,
          operatorNoticeFailureCode: "operator_notice_failed",
          operatorNoticeAttempts: 1,
          operatorNoticeRetryAt: paidAt.add({ hours: 1 }),
          contractCancelledAt: paidAt,
        });
        const failingCancellation = await insertWithdrawn("cancellation", {
          paidAmountValue: 0,
          refundAmountValue: 0,
          receiptSentAt: paidAt,
          operatorNotifiedAt: paidAt,
          cancellationFailureCode: "reservation_dotypos_unavailable",
          cancellationAttempts: 1,
          cancellationRetryAt: paidAt.add({ hours: 1 }),
        });
        const settled = await insertWithdrawn("settled", {
          paidAmountValue: 480_000,
          refundAmountValue: 120_000,
          receiptSentAt: paidAt,
          operatorNotifiedAt: paidAt,
          contractCancelledAt: paidAt,
          settledAt: paidAt,
          // A failure the step later recovered from no longer counts.
          cancellationAttempts: 2,
        });
        const notWithdrawn = await insertReservation({
          customerId,
          label: "withdrawal-none",
          reservationState: "confirmed",
          fulfillmentState: "fulfilled",
        });
        const refundRequired = await insertReservation({
          customerId,
          label: "withdrawal-payment-refund",
          reservationState: "cancelled",
          fulfillmentState: "not_started",
        });
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: paymentAttemptIdSchema.make(`attempt-withdrawal-${runId}`),
            workspaceReservationId: refundRequired,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `order-withdrawal-${runId}`
            ),
            state: "paid",
            refundState: "required",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );

        expect(await listIds("needs_attention")).toEqual(
          [
            owesRefund,
            failingReceipt,
            failingNotice,
            failingCancellation,
            refundRequired,
          ].sort()
        );
        expect(await listIds("needs_refund")).toEqual(
          [owesRefund, refundRequired].sort()
        );

        const listed = await run((administration) =>
          administration.listReservations({ customerId })
        );
        const item = (id: WorkspaceReservationId) =>
          listed.items.find((candidate) => candidate.id === id);
        expect(item(owesRefund)).toMatchObject({
          withdrawal: {
            refundAmount: { value: 120_000, exponent: 2, currency: "CZK" },
            refundAmountDue: { value: 60_000, exponent: 2, currency: "CZK" },
            settlement: "in_progress",
          },
          status: { code: "withdrawn" },
          statusNoteCode: "needs_refund",
        });
        expect(item(failingReceipt)).toMatchObject({
          withdrawal: {
            refundAmount: { value: 0 },
            settlement: "needs_attention",
          },
          status: { code: "cancellation_issue", group: "attention" },
          statusNoteCode: null,
        });
        expect(item(settled)).toMatchObject({
          withdrawal: { settlement: "settled" },
          status: { code: "withdrawn" },
          statusNoteCode: null,
        });
        expect(item(notWithdrawn)?.withdrawal).toBeUndefined();
        expect(item(notWithdrawn)?.status.code).toBe("complete");

        const [withdrawnDetail, activeDetail] = await Promise.all(
          [owesRefund, notWithdrawn].map((id) =>
            run((administration) => administration.loadReservation(id), {
              getReservation: () => Effect.succeed(Option.none()),
            })
          )
        );
        expect(withdrawnDetail?.canCancel).toBe(false);
        expect(activeDetail?.canCancel).toBe(true);
      });
    });

    test.each([
      ["was never made", null, []],
      [
        "ran out",
        Temporal.Instant.from("2026-10-05T08:00:00Z"),
        ["reservation_held", "hold_expired"],
      ],
    ] as const)(
      "tells of an expired hold only when one existed: it %s",
      async (_label, reservationCreatedAt, expected) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: { reservation: "hold_expired" },
            customer: makeCustomerId("hold-expired-history"),
            overrides: {
              reservationCreatedAt,
              reservationHoldExpiredAt: Temporal.Instant.from(
                "2026-10-05T08:10:00Z"
              ),
              ...(!reservationCreatedAt && {
                dotyposReservationId: null,
                holdOutcome: "replaced" as const,
              }),
            },
          })
        );
        reservationIds.push(id);

        const detail = await run(
          (administration) => administration.loadReservation(id),
          { getReservation: () => Effect.succeed(Option.none()) }
        );

        const kinds = detail?.timeline.flatMap(({ event }) =>
          event.kind === "reservation_held" || event.kind === "hold_expired"
            ? [event.kind]
            : []
        );
        expect(kinds).toEqual([...expected]);
      }
    );

    test.each(["reservation_payment_windows", "pass_entry_claims"])(
      "opens a booking staff can cancel while %s is locked, and says its payment is unknown",
      async (table) => {
        const booking = await insertReservation({
          customerId: makeCustomerId(`locked-${table}`),
          label: `locked-${table}`,
          reservationState: "confirmed",
          fulfillmentState: "fulfilled",
        });
        const load = () =>
          run((administration) => administration.loadReservation(booking), {
            getReservation: () => Effect.succeed(Option.none()),
          });
        expect((await load())?.paymentFacts?.funding).not.toBe("unavailable");

        const lock = await testDatabase.pool.connect();
        try {
          await lock.query("begin");
          await lock.query(`lock table ${table} in access exclusive mode`);

          // Well before the database's own statement timeout would end it.
          const detail = await Promise.race([
            load(),
            Bun.sleep(8000).then(() => "still waiting" as const),
          ]);

          expect(detail).toMatchObject({
            canCancel: true,
            paymentFacts: {
              funding: "unavailable",
              amounts: [],
              passEntry: null,
            },
          });
        } finally {
          await lock.query("rollback");
          lock.release();
        }
      }
    );

    test.each(["not_started", "failed"] as const)(
      "says nothing was paid for a booking whose payment is %s",
      async (payment) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: { reservation: "held", payment },
            customer: makeCustomerId(`unpaid-${payment}`),
          })
        );
        reservationIds.push(id);

        const detail = await run(
          (administration) => administration.loadReservation(id),
          { getReservation: () => Effect.succeed(Option.none()) }
        );

        expect(detail?.paymentFacts).toEqual({
          funding: "unpaid",
          amounts: [],
          passEntry: null,
        });
      }
    );

    test("says what finishing a booking cancelled only in Dotypos needs", async () => {
      const confirmed = await insertReservation({
        customerId: makeCustomerId("dotypos-only-cancelled"),
        label: "dotypos-only-cancelled",
        reservationState: "confirmed",
        fulfillmentState: "fulfilled",
      });
      const versionDate = "2026-12-20T10:00:00.123456Z";
      const load = (status: "CONFIRMED" | "CANCELLED") =>
        run((administration) => administration.loadReservation(confirmed), {
          getReservation: (id) =>
            Effect.succeed(
              Option.some({
                reservation: Schema.decodeUnknownSync(DotyposReservationSchema)(
                  {
                    id,
                    _branchId: "branch",
                    _cloudId: "cloud",
                    _customerId: "customer",
                    _tableId: "table",
                    startDate: "2026-06-15T22:00:00.000Z",
                    endDate: "2026-06-16T22:00:00.000Z",
                    seats: "1",
                    status,
                    versionDate,
                  }
                ),
                customer: dotyposCustomerFixture(
                  makeCustomerId("dotypos-only-cancelled")
                ),
              })
            ),
        });

      expect(await load("CONFIRMED")).toMatchObject({
        canCancel: true,
        dotyposCancellation: null,
      });
      // Nothing was paid with an entry, so there is nothing to ask.
      expect(await load("CANCELLED")).toMatchObject({
        canCancel: true,
        dotyposCancellation: {
          bookingUpdatedAt: versionDate,
          asksCancelledInTime: false,
        },
      });

      const account = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).account("pack-holder")
      );
      accountIds.push(account.accountId);
      const passId = crypto.randomUUID();
      await testDatabase.pool.query(
        `with pass_order as (
           insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at)
           values ($1, 'pass-purchase', 'pack', 'paid', 'fulfilled', now(), now()) returning id)
         insert into pass_purchases (id, buyer_account_id, holder_account_id, product, tier, entry_count, status, valid_from, valid_until, quote, locale, created_at)
         select id, $2, $2, 'entry-pack', 'open-space', 5, 'active', '2026-01-01', '2099-01-01', '{}', 'en-US', now() from pass_order`,
        [passId, account.accountId]
      );
      await testDatabase.pool.query(
        "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, '2026-06-16', 'consumed')",
        [confirmed, passId]
      );
      try {
        // The booked day is long over and nothing recorded a sighting.
        expect(await load("CANCELLED")).toMatchObject({
          dotyposCancellation: { asksCancelledInTime: true },
        });
        await testDatabase.pool.query(
          "update workspace_reservations set dotypos_cancellation_seen_at = '2026-06-16T10:00:00Z' where id = $1",
          [confirmed]
        );
        expect(await load("CANCELLED")).toMatchObject({
          dotyposCancellation: { asksCancelledInTime: false },
        });
      } finally {
        await testDatabase.pool.query(
          "delete from pass_entry_claims where pass_id = $1",
          [passId]
        );
        await testDatabase.pool.query(
          "delete from pass_purchases where id = $1",
          [passId]
        );
        await testDatabase.pool.query("delete from orders where id = $1", [
          passId,
        ]);
      }
    });

    describe("reservation author", () => {
      const insertAccount = async (linkedCustomer: DotyposCustomerId) => {
        const account = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).account("admin-author", {
            linkedCustomer,
          })
        );
        accountIds.push(account.accountId);
        return account;
      };

      const insertAuthoredReservation = async (
        customerId: DotyposCustomerId,
        author: CustomerAccountId
      ) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: { reservation: "draft" },
            customer: customerId,
            author,
          })
        );
        reservationIds.push(id);
        return id;
      };

      test("names an author who booked for someone else and omits the customer's own", async () => {
        const customerId = makeCustomerId("booked-for");
        const author = await insertAccount(authorCustomerId);
        const own = await insertAccount(customerId);
        const bookedForSomeoneElse = await insertAuthoredReservation(
          customerId,
          author.accountId
        );
        const bookedForThemselves = await insertAuthoredReservation(
          customerId,
          own.accountId
        );

        const [other, self] = await Promise.all(
          [bookedForSomeoneElse, bookedForThemselves].map((id) =>
            run((administration) => administration.loadReservation(id))
          )
        );

        expect(other?.author).toEqual({
          kind: "account",
          customerId: authorCustomerId,
          displayName: "Ada Author",
          hasName: true,
          lifecycle: "active",
          email: author.email,
        });
        expect(self?.author).toBeNull();
      });
    });

    test("offers to restore a cancelled paid reservation unless its checkout session has an active reservation", async () => {
      const insertReservation = async (
        label: string,
        stage: Parameters<
          ReturnType<typeof workspaceFixtures>["reservation"]
        >[0]["stage"],
        overrides: Parameters<
          ReturnType<typeof workspaceFixtures>["reservation"]
        >[0]["overrides"]
      ) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage,
            customer: makeCustomerId(label),
            overrides,
          })
        );
        reservationIds.push(id);
        return id;
      };
      const cancelledAt = Temporal.Now.instant();
      const insertCancelled = (label: string, checkoutSessionKey: string) =>
        insertReservation(
          label,
          {
            reservation: "cancelled",
            payment: "paid",
            fulfillment: "fulfilled",
          },
          {
            checkoutSessionKey:
              checkoutSessionKeySchema.make(checkoutSessionKey),
            dotyposReservationId: bookingId(label),
            reservationConfirmedAt: cancelledAt.subtract({ hours: 1 }),
            cancellationEmailSentAt: cancelledAt,
          }
        );
      const restorable = await insertCancelled(
        "restorable",
        `restorable-session-${runId}`
      );
      const replacedSession = `replaced-session-${runId}`;
      const replaced = await insertCancelled("replaced", replacedSession);
      await insertReservation(
        "replaced-successor",
        { reservation: "held" },
        { checkoutSessionKey: checkoutSessionKeySchema.make(replacedSession) }
      );

      const [restorableDetail, replacedDetail] = await Promise.all(
        (
          [
            [restorable, "restorable"],
            [replaced, "replaced"],
          ] as const
        ).map(([reservationId, label]) =>
          run(
            (administration) =>
              administration.loadReservation(
                workspaceReservationIdSchema.make(reservationId)
              ),
            { getReservation: () => dotyposBooking(label, "CANCELLED") }
          )
        )
      );
      const heldInDotypos = await run(
        (administration) => administration.loadReservation(restorable),
        { getReservation: () => dotyposBooking("restorable", "CONFIRMED") }
      );

      // Such as after a restore that stopped once Dotypos had confirmed it.
      expect(heldInDotypos?.reservation).toMatchObject({
        restorationNoteCode: "confirmed_in_dotypos",
        statusNoteCode: null,
      });
      expect(heldInDotypos?.operatorNotice).toBeNull();
      expect(heldInDotypos?.canRestore).toBe(true);
      expect(restorableDetail?.operatorNotice).toBeNull();
      expect(restorableDetail?.canRestore).toBe(true);
      expect(restorableDetail?.restoration).toEqual({
        cancellationEmailRecorded: true,
        issuesNewAccess: true,
        // It had no invoice, so restoring issues none.
        issuesNewInvoice: false,
        clearsRefundRequirement: false,
        refundedPayment: null,
      });
      expect(replacedDetail?.canRestore).toBe(false);
      expect(replacedDetail?.restoration).toBeNull();
    });

    test("a cancelled day of an Unlimited pass that Dotypos keeps isn't a half-finished restore", async () => {
      const customerId = makeCustomerId("pass-day");
      const id = await insertReservation({
        customerId,
        label: "pass-day",
        reservationState: "cancelled",
        fulfillmentState: "fulfilled",
      });
      const load = async () => {
        const booking = dotyposBooking("pass-day", "CONFIRMED");
        const [detail, list] = await Promise.all([
          run((administration) => administration.loadReservation(id), {
            getReservation: () => booking,
          }),
          run(
            (administration) =>
              administration.listReservations({
                customerId,
                includePassDays: true,
              }),
            {
              listReservations: () =>
                booking.pipe(Effect.map(({ value }) => [value.reservation])),
            }
          ),
        ]);
        return [detail?.reservation, ...list.items].map(
          (shown) => shown?.restorationNoteCode
        );
      };
      expect(await load()).toEqual([
        "confirmed_in_dotypos",
        "confirmed_in_dotypos",
      ]);

      const account = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).account("pass-day-holder")
      );
      accountIds.push(account.accountId);
      const passId = crypto.randomUUID();
      await testDatabase.pool.query(
        `with pass_order as (
           insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at)
           values ($1, 'pass-purchase', $3, 'paid', 'fulfilled', now(), now()) returning id)
         insert into pass_purchases (id, buyer_account_id, holder_account_id, product, tier, unlimited_coffee, status, valid_from, valid_until, quote, locale, created_at)
         select id, $2, $2, 'unlimited', 'open-space', false, 'active', '2026-01-01', '2099-01-01', '{}', 'en-US', now() from pass_order`,
        [passId, account.accountId, customerId]
      );
      try {
        await testDatabase.pool.query(
          "update workspace_reservations set pass_id = $2, service_date = '2026-06-01', pass_day_table_id = 'pass-day-table' where id = $1",
          [id, passId]
        );
        expect(await load()).toEqual([undefined, undefined]);
      } finally {
        await testDatabase.pool.query(
          "update workspace_reservations set pass_id = null, service_date = null, pass_day_table_id = null where id = $1",
          [id]
        );
        await testDatabase.pool.query(
          "delete from pass_purchases where id = $1",
          [passId]
        );
        await testDatabase.pool.query("delete from orders where id = $1", [
          passId,
        ]);
      }
    });

    describe("what a restore still owes", () => {
      const confirmedAt = Temporal.Now.instant().subtract({ hours: 2 });
      const cancelledAt = confirmedAt.add({ hours: 1 });

      /** A booking that was cancelled once and is confirmed again. */
      const insertRestored = async (
        label: string,
        overrides: Pick<
          typeof workspaceReservations.$inferInsert,
          "cancellationEmailSentAt" | "reservationConfirmedAt"
        > = {}
      ) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: {
              reservation: "confirmed",
              payment: "paid",
              fulfillment: "fulfilled",
            },
            customer: makeCustomerId(label),
            overrides: { reservationConfirmedAt: confirmedAt, ...overrides },
          })
        );
        reservationIds.push(id);
        await Effect.runPromise(
          testDatabase.db.insert(customerEvents).values({
            kind: "reservation-cancelled",
            occurredAt: cancelledAt,
            dotyposCustomerId: makeCustomerId(label),
            workspaceReservationId: id,
          })
        );
        return id;
      };
      const load = async (
        id: WorkspaceReservationId,
        options?: Parameters<typeof run>[1]
      ) => {
        const detail = await run(
          (administration) => administration.loadReservation(id),
          { getReservation: () => Effect.succeedNone, ...options }
        );
        if (!detail) throw new Error("Expected the reservation's detail");
        return {
          owed: detail.restorationOwed,
          group: detail.reservation.status.group,
          note: getAdministrationReservationNote(detail.reservation),
        };
      };

      test("shows an owed email on the booking, and finds it by the attention filter", async () => {
        const id = await insertRestored("owed-email", {
          cancellationEmailSentAt: cancelledAt,
        });

        expect(await load(id)).toEqual({
          owed: { email: true, invoice: false },
          group: "attention",
          note: "restoration_unfinished",
        });
        const attention = await run((administration) =>
          administration.listReservations({
            customerId: makeCustomerId("owed-email"),
            status: "needs_attention",
          })
        );
        expect(attention.items.map((item) => item.id)).toEqual([id]);
      });

      test("shows money held at Nexi first, and keeps what the restore owes beside it", async () => {
        const id = await insertRestored("owed-and-held", {
          cancellationEmailSentAt: cancelledAt,
        });
        const paymentAttemptId = paymentAttemptIdSchema.make(
          `held-attempt-${runId}`
        );
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: paymentAttemptId,
            workspaceReservationId: id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `H${runId.replaceAll("-", "").slice(0, 17)}`
            ),
            state: "expired",
            failureCode: "synthetic_expiry",
            lastProviderStatus: "workspace_money_not_captured",
            amountValue: 12_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );
        const loadBoth = async () => {
          const detail = await run(
            (administration) => administration.loadReservation(id),
            { getReservation: () => Effect.succeedNone }
          );
          return {
            owed: detail?.restorationOwed,
            unsettled: detail?.unsettledPayments,
            status: detail?.reservation.status.code,
            note:
              detail && getAdministrationReservationNote(detail.reservation),
          };
        };
        const owed = { email: true, invoice: false };

        expect(await loadBoth()).toEqual({
          owed,
          unsettled: [{ paymentAttemptId, problem: "not_captured" }],
          status: "recovery_review",
          note: "payment_review",
        });

        // Staff cancelled the authorization in Nexi, and the job saw it.
        await Effect.runPromise(
          testDatabase.db
            .update(paymentAttempts)
            .set({ lastProviderStatus: "VOIDED" })
            .where(eq(paymentAttempts.id, paymentAttemptId))
        );
        expect(await loadBoth()).toEqual({
          owed,
          unsettled: [],
          status: "confirmation_issue",
          note: "restoration_unfinished",
        });
      });

      test("owes nothing once finished, nor when a late payment confirmed the booking after its cancellation email", async () => {
        const finishedRestore = await insertRestored("finished-restore");
        const latePayment = await insertRestored("late-confirmation", {
          cancellationEmailSentAt: cancelledAt,
          reservationConfirmedAt: cancelledAt.add({ minutes: 5 }),
        });

        for (const id of [finishedRestore, latePayment]) {
          expect(await load(id)).toEqual({
            owed: null,
            group: "complete",
            note: null,
          });
        }
      });

      test("shows an owed invoice the booking asked for at payment and its cancellation withheld", async () => {
        const id = await insertRestored("withheld-invoice");
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: paymentAttemptIdSchema.make(`withheld-attempt-${runId}`),
            workspaceReservationId: id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `W${runId.replaceAll("-", "").slice(0, 17)}`
            ),
            state: "paid",
            amountValue: 12_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );
        await Effect.runPromise(
          testDatabase.db
            .update(workspaceReservations)
            .set({
              activePaymentAttemptId: paymentAttemptIdSchema.make(
                `withheld-attempt-${runId}`
              ),
            })
            .where(eq(workspaceReservations.id, id))
        );

        const requested = await load(id, { invoiceRequestedAtPayment: true });
        const unrequested = await load(id);

        expect(requested.owed).toEqual({ email: false, invoice: true });
        expect(unrequested.owed).toBeNull();
      });
    });

    test("shows the access name stored on the grant, or the reservation-built name of a grant created before names were stored", async () => {
      const insertGrant = async (
        label: string,
        values: Pick<
          typeof reservationAccessGrants.$inferInsert,
          "state" | "accessName" | "failureCode" | "provisioningStartedAt"
        >
      ) => {
        // Without a Dotypos booking, the detail loads from Neon alone.
        const { id: reservationId } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: { reservation: "draft" },
            customer: makeCustomerId(label),
          })
        );
        reservationIds.push(reservationId);
        const startsAt = Temporal.Instant.from("2099-07-01T08:00:00Z");
        const [grant] = await Effect.runPromise(
          testDatabase.db
            .insert(reservationAccessGrants)
            .values({
              workspaceReservationId: reservationId,
              deviceId: IgloohomeDeviceIdSchema.make("EK1"),
              ...values,
              accessStartsAt: startsAt,
              accessEndsAt: startsAt.add({ hours: 8 }),
            })
            .returning({ id: reservationAccessGrants.id })
        );
        return { reservationId, grantId: grant?.id };
      };
      const stored = await insertGrant("access-stored", {
        state: "uncertain",
        accessName: "Deskohub stored-name",
        failureCode: "provider_outcome_ambiguous",
      });
      // A deployment that predates stored names created these grants.
      const legacyPending = await insertGrant("access-legacy-pending", {
        state: "pending",
        accessName: null,
      });
      const legacyUncertain = await insertGrant("access-legacy-uncertain", {
        state: "uncertain",
        accessName: null,
        failureCode: "provider_outcome_ambiguous",
      });
      const legacyStaleProvisioning = await insertGrant(
        "access-legacy-provisioning",
        {
          state: "provisioning",
          accessName: null,
          provisioningStartedAt: Temporal.Now.instant().subtract({
            hours: 1,
          }),
        }
      );

      const [
        storedDetail,
        legacyPendingDetail,
        legacyUncertainDetail,
        legacyStaleProvisioningDetail,
      ] = await Promise.all(
        [stored, legacyPending, legacyUncertain, legacyStaleProvisioning].map(
          ({ reservationId }) =>
            run((administration) =>
              administration.loadReservation(reservationId)
            )
        )
      );

      expect(storedDetail?.accessGrant?.accessName).toBe(
        "Deskohub stored-name"
      );
      expect(legacyPendingDetail?.accessGrant?.accessName).toBe(
        `Deskohub ${legacyPending.reservationId}`.slice(0, 60)
      );
      expect(legacyUncertainDetail?.accessGrant?.accessName).toBe(
        `Deskohub ${legacyUncertain.reservationId}`.slice(0, 60)
      );
      expect(legacyStaleProvisioningDetail?.accessGrant?.accessName).toBe(
        `Deskohub ${legacyStaleProvisioning.reservationId}`.slice(0, 60)
      );
    });

    describe("reservation export", () => {
      test("exports every reservation the list filters match, in list order", async () => {
        const customerId = makeCustomerId("export");
        const otherCustomerId = makeCustomerId("export-other");
        const complete: WorkspaceReservationId[] = [];
        for (let index = 0; index < 30; index += 1) {
          complete.push(
            await insertReservation({
              customerId,
              fulfillmentState: "fulfilled",
              label: `export-complete-${index}`,
              reservationState: "confirmed",
            })
          );
        }
        const cancelled = await insertReservation({
          customerId,
          fulfillmentState: "fulfilled",
          label: "export-cancelled",
          reservationState: "cancelled",
        });
        await insertReservation({
          customerId: otherCustomerId,
          fulfillmentState: "fulfilled",
          label: "export-other-customer",
          reservationState: "confirmed",
        });
        const input = {
          customerId,
          direction: "asc",
          sort: "created",
          status: "complete",
          type: "cowork",
        } as const;

        const [exported, firstPage, secondPage, otherType] = await Promise.all([
          run((administration) => administration.exportReservations(input)),
          run((administration) =>
            administration.listReservations({ ...input, page: 1 })
          ),
          run((administration) =>
            administration.listReservations({ ...input, page: 2 })
          ),
          run((administration) =>
            administration.exportReservations({
              ...input,
              type: "meeting-room",
            })
          ),
        ]);

        expect(exported.map(({ id }) => id)).toEqual(
          [...firstPage.items, ...secondPage.items].map(({ id }) => id)
        );
        expect(exported).toHaveLength(30);
        expect(exported.map(({ id }) => id).sort()).toEqual(complete.sort());
        expect(exported.map(({ id }) => id)).not.toContain(cancelled);
        expect(otherType).toEqual([]);
        // Dotypos returned neither the bookings nor the customer, which an
        // export keeps as empty details instead of failing.
        expect(exported[0]?.customer).toBeNull();
        expect(exported[0]?.startsAt).toBeNull();
        expect(exported[0]?.dotyposReservationId).toBe(
          DotyposReservationIdSchema.make(`booking-export-complete-0-${runId}`)
        );
      });

      test("exports more reservations than Postgres's parameter limit, in date order", async () => {
        const customerId = makeCustomerId("export-large");
        const reservationCount = 65_600;
        const labels = Array.from(
          { length: reservationCount },
          (_, index) => `export-large-${index}`
        );
        // One raw statement: the fixture's chunked inserts take about three
        // times as long for this many rows.
        await testDatabase.pool.query(
          `insert into workspace_reservations (
            id, checkout_attempt_key, author_account_id, dotypos_customer_id,
            dotypos_reservation_id, reservation_state, payment_state, paid_at,
            fulfillment_state, fulfilled_at, reservation_details, locale
          )
          select 'admin-' || label, 'attempt-' || label, $3, $2,
            'booking-' || label, 'confirmed', 'paid', now(), 'fulfilled', now(),
            '{"kind":"cowork","entryTier":"open-space","coffee":false}'::jsonb,
            'en-US'
          from unnest($1::text[]) as label`,
          [
            labels.map((label) => `${label}-${runId}`),
            customerId,
            fixtureReservationAuthorId,
          ]
        );
        reservationIds.push(
          ...labels.map((label) =>
            workspaceReservationIdSchema.make(`admin-${label}-${runId}`)
          )
        );
        // Dotypos orders the bookings in the reverse of their insertion.
        const expected = labels.toReversed().map(bookingId);
        const bookings = expected.map((id, index) => ({
          _branchId: "branch",
          _cloudId: "cloud",
          _customerId: "dotypos-customer",
          endDate: "2026-10-10T10:00:00Z",
          id,
          seats: "1",
          startDate: Temporal.Instant.from("2026-10-01T08:00:00Z")
            .add({ seconds: index })
            .toString(),
          status: "CONFIRMED" as const,
        }));
        const exported = await run(
          (administration) =>
            administration.exportReservations({
              customerId,
              direction: "asc",
              from: "2026-10-01",
              sort: "date",
              to: "2026-10-31",
            }),
          {
            listReservations: () => Effect.succeed(bookings),
            getReservationsByIds: (ids) =>
              Effect.succeed(bookings).pipe(
                Effect.flatMap((records) =>
                  makeInMemoryDotypos({
                    reservations: records,
                  }).service.getReservationsByIds(ids)
                )
              ),
          }
        );

        expect(
          exported.map(({ dotyposReservationId }) => dotyposReservationId)
        ).toEqual(expected);
      });

      test("orders an early-setup meeting room by its booked start", async () => {
        const customerId = makeCustomerId("early-setup-order");
        const reservations = [
          // Dotypos holds the early-setup room from 23:45 for a midnight
          // booking, ahead of the bookings starting before midnight.
          {
            label: "early-setup-order-setup",
            details: { kind: "meeting-room", earlySetup: true },
            heldFrom: "2026-10-09T21:45:00Z",
          },
          {
            label: "early-setup-order-unflagged",
            details: { kind: "meeting-room" },
            heldFrom: "2026-10-09T21:50:00Z",
          },
          {
            label: "early-setup-order-cowork",
            details: openSpaceDetails,
            heldFrom: "2026-10-09T21:55:00Z",
          },
        ] as const;
        for (const { label, details } of reservations) {
          const { id } = await Effect.runPromise(
            workspaceFixtures(testDatabase.db).reservation({
              stage: {
                reservation: "confirmed",
                payment: "paid",
                fulfillment: "fulfilled",
              },
              customer: customerId,
              details,
              overrides: { dotyposReservationId: bookingId(label) },
            })
          );
          reservationIds.push(id);
        }
        const bookings = reservations.map(({ label, heldFrom }) => ({
          _branchId: "branch",
          _cloudId: "cloud",
          _customerId: customerId,
          endDate: "2026-10-10T02:00:00Z",
          id: bookingId(label),
          seats: "1",
          startDate: heldFrom,
          status: "CONFIRMED" as const,
        }));
        const exportOrder = (
          input: Pick<
            AdministrationReservationExportInput,
            "direction" | "from" | "to"
          >
        ) =>
          run(
            (administration) =>
              administration.exportReservations({
                ...input,
                customerId,
                sort: "date",
              }),
            {
              listReservations: (options) =>
                Effect.succeed(
                  options?.order === "startDateDescending"
                    ? bookings.toReversed()
                    : bookings
                ),
              getReservationsByIds: (ids, readOptions) => {
                const options = { ...readOptions, ids: [...ids] };
                return Effect.succeed(
                  options?.order === "startDateDescending"
                    ? bookings.toReversed()
                    : bookings
                ).pipe(
                  Effect.flatMap((records) =>
                    makeInMemoryDotypos({
                      reservations: records,
                    }).service.getReservationsByIds(ids)
                  )
                );
              },
            }
          ).then((exported) =>
            exported.map(({ dotyposReservationId }) => dotyposReservationId)
          );
        const bookedOrder = [
          "early-setup-order-unflagged",
          "early-setup-order-cowork",
          "early-setup-order-setup",
        ].map(bookingId);

        expect(await exportOrder({ direction: "asc" })).toEqual(bookedOrder);
        expect(await exportOrder({ direction: "desc" })).toEqual(
          bookedOrder.toReversed()
        );
        expect(
          await exportOrder({
            direction: "asc",
            from: "2026-10-09",
            to: "2026-10-10",
          })
        ).toEqual(bookedOrder);
      });
    });

    describe("stored reservation details", () => {
      const customerId = makeCustomerId("stored-details");
      const favoriteOfficeCustomerId = makeCustomerId("stored-details-office");
      const favoriteTableCustomerId = makeCustomerId("stored-details-table");
      const products = {
        openSpace: openSpaceDetails,
        reservedDesk: {
          kind: "cowork",
          entryTier: "reserved-desk",
          coffee: true,
          monitorOption: "2x27-4k",
        },
        retiredProfi: {
          kind: "cowork",
          entryTier: "profi",
          coffee: true,
          monitorOption: "2x32-qhd",
        },
        meetingRoom: {
          kind: "meeting-room",
          duration: { unit: "hour", amount: 4 },
        },
        office: { kind: "office", seats: 4, dayCount: 3 },
        table: { kind: "table", seats: 4, durationMinutes: 90 },
      } as const satisfies Record<string, StoredWorkspaceReservationDetails>;
      type Product = keyof typeof products;
      const ids = new Map<WorkspaceReservationId, Product>();

      const insert = async (
        customer: DotyposCustomerId,
        label: string,
        details: StoredWorkspaceReservationDetails
      ) => {
        const { id } = await Effect.runPromise(
          workspaceFixtures(testDatabase.db).reservation({
            stage: {
              reservation: "confirmed",
              payment: "paid",
              fulfillment: "fulfilled",
            },
            customer,
            details,
            overrides: {
              dotyposReservationId: bookingId(`stored-details-${label}`),
            },
          })
        );
        reservationIds.push(id);
        return id;
      };

      beforeAll(async () => {
        for (const [product, details] of [
          ["openSpace", products.openSpace],
          ["reservedDesk", products.reservedDesk],
          ["retiredProfi", products.retiredProfi],
          ["meetingRoom", products.meetingRoom],
          ["office", products.office],
          ["table", products.table],
        ] as const) {
          ids.set(await insert(customerId, product, details), product);
        }
        await insert(favoriteOfficeCustomerId, "office-a", products.office);
        await insert(favoriteOfficeCustomerId, "office-b", products.office);
        await insert(favoriteOfficeCustomerId, "cowork", products.openSpace);
        await insert(favoriteTableCustomerId, "table-a", products.table);
        await insert(favoriteTableCustomerId, "table-b", {
          kind: "table",
          seats: 6,
          durationMinutes: 60,
        });
        await insert(
          favoriteTableCustomerId,
          "table-cowork",
          products.openSpace
        );
      });

      const nameOf = (details: StoredWorkspaceReservationDetails) =>
        getAdministrationReservationProductTitle(
          getAdministrationReservationProduct(details),
          "en-US"
        );

      const productsOf = (items: readonly { readonly id: string }[]) =>
        items.map(({ id }) => ids.get(workspaceReservationIdSchema.make(id)));

      test("filters reservations by their product family", async () => {
        const listed = await Promise.all(
          (["cowork", "meeting-room", "office", "table"] as const).map((type) =>
            run((administration) =>
              administration.listReservations({ customerId, type })
            )
          )
        );

        expect(listed.map(({ items }) => productsOf(items).sort())).toEqual([
          ["openSpace", "reservedDesk", "retiredProfi"],
          ["meetingRoom"],
          ["office"],
          ["table"],
        ]);
      });

      test("sorts reservations by the product name staff see", async () => {
        const [ascending, descending] = await Promise.all(
          (["asc", "desc"] as const).map((direction) =>
            run((administration) =>
              administration.listReservations({
                customerId,
                direction,
                sort: "reservation",
              })
            )
          )
        );

        const byName = Object.entries(products)
          .map(([product, details]) => ({ product, name: nameOf(details) }))
          .sort((left, right) => left.name.localeCompare(right.name, "en"))
          .map(({ product }) => product);
        expect(productsOf(ascending?.items ?? [])).toEqual(byName);
        expect(productsOf(descending?.items ?? [])).toEqual(
          byName.toReversed()
        );
      });

      test("names each reservation's product", async () => {
        const { items } = await run((administration) =>
          administration.listReservations({ customerId, sort: "created" })
        );
        const loaded = await Promise.all(
          [...ids.keys()].map((id) =>
            run((administration) => administration.loadReservationProduct(id))
          )
        );

        expect(
          Object.fromEntries(
            items.map((item) => [
              ids.get(item.id),
              { type: item.type, product: item.product, label: item.typeLabel },
            ])
          )
        ).toEqual({
          openSpace: {
            type: "cowork",
            product: { kind: "cowork", tier: "open-space" },
            label: nameOf(products.openSpace),
          },
          reservedDesk: {
            type: "cowork",
            product: { kind: "cowork", tier: "reserved-desk" },
            label: nameOf(products.reservedDesk),
          },
          retiredProfi: {
            type: "cowork",
            product: { kind: "cowork", tier: "profi" },
            label: nameOf(products.retiredProfi),
          },
          meetingRoom: {
            type: "meeting-room",
            product: { kind: "meeting-room" },
            label: nameOf(products.meetingRoom),
          },
          office: {
            type: "office",
            product: { kind: "office" },
            label: nameOf(products.office),
          },
          table: {
            type: "table",
            product: { kind: "table" },
            label: nameOf(products.table),
          },
        });
        expect(loaded).toEqual([
          { kind: "cowork", tier: "open-space" },
          { kind: "cowork", tier: "reserved-desk" },
          { kind: "cowork", tier: "profi" },
          { kind: "meeting-room" },
          { kind: "office" },
          { kind: "table" },
        ]);
      });

      test("picks the most booked product as the customer's favorite", async () => {
        const [mixed, offices, tables] = await Promise.all(
          [customerId, favoriteOfficeCustomerId, favoriteTableCustomerId].map(
            (customer) =>
              run((administration) =>
                administration.loadCustomerActivity(customer)
              )
          )
        );

        // A tie goes to the first family and tier by name.
        expect(mixed?.stats.favoriteReservationProduct).toEqual({
          kind: "cowork",
          tier: "open-space",
        });
        expect(mixed?.stats.favoriteProduct).toBe(nameOf(products.openSpace));
        expect(offices?.stats.favoriteReservationProduct).toEqual({
          kind: "office",
        });
        expect(offices?.stats.favoriteProduct).toBe(nameOf(products.office));
        expect(tables?.stats.favoriteReservationProduct).toEqual({
          kind: "table",
        });
        expect(tables?.stats.favoriteProduct).toBe(nameOf(products.table));
        expect(productsOf(mixed?.reservations ?? []).sort()).toEqual(
          Object.keys(products).sort()
        );
      });
    });

    /** A confirmed Dotypos booking on 10 August 2099 for the customer. */
    const liveBooking = (
      label: string,
      customerId: DotyposCustomerId,
      tableId = "table-desk"
    ) =>
      ({
        _branchId: "branch",
        _cloudId: "cloud",
        _customerId: customerId,
        _tableId: tableId,
        id: bookingId(label),
        startDate: "2099-08-10T08:00:00Z",
        endDate: "2099-08-10T16:00:00Z",
        seats: "1",
        status: "CONFIRMED",
      }) as const;

    describe("booking detail", () => {
      test("loads a booking with its Workspace reservation and table", async () => {
        const customerId = makeCustomerId("booking-detail");
        const reservationId = await insertReservation({
          customerId,
          fulfillmentState: "fulfilled",
          label: "booking-detail",
          reservationState: "confirmed",
        });

        const detail = await run(
          (administration) =>
            administration.loadBooking(bookingId("booking-detail")),
          {
            getReservation: () =>
              Effect.succeed(
                Option.some({
                  customer: { id: customerId, firstName: "Bea" },
                  reservation: liveBooking("booking-detail", customerId),
                })
              ),
            getTables: () =>
              Effect.succeed([
                { id: "table-window", name: "Window" },
                { id: "table-desk", name: "Desk 4", locationName: "Upstairs" },
              ]),
          }
        );

        expect(detail?.references).toEqual({
          bookingId: bookingId("booking-detail"),
          customerId,
          workspaceReservationId: reservationId,
        });
        expect(detail?.booking).toMatchObject({
          customerId,
          tableId: "table-desk",
          tableName: "Desk 4",
          tableLocation: "Upstairs",
          linkedReservation: {
            id: reservationId,
            product: { kind: "cowork", tier: "open-space" },
          },
        });
      });

      test("loads a booking no Workspace reservation links, at a table Dotypos no longer lists", async () => {
        const customerId = makeCustomerId("booking-unlinked");

        const detail = await run(
          (administration) =>
            administration.loadBooking(bookingId("booking-unlinked")),
          {
            getReservation: () =>
              Effect.succeed(
                Option.some({
                  customer: null,
                  reservation: liveBooking(
                    "booking-unlinked",
                    customerId,
                    "table-removed"
                  ),
                })
              ),
            getTables: () =>
              Effect.succeed([{ id: "table-desk", name: "Desk 4" }]),
          }
        );

        expect(detail?.references).toEqual({
          bookingId: bookingId("booking-unlinked"),
          customerId,
          workspaceReservationId: null,
        });
        expect(detail?.booking).toMatchObject({
          customer: null,
          tableId: "table-removed",
          tableName: null,
          tableLocation: null,
          linkedReservation: null,
        });
      });
    });

    describe("reservation detail on its booking's date", () => {
      const insertBooked = (label: string) =>
        insertReservation({
          customerId: makeCustomerId(label),
          fulfillmentState: "fulfilled",
          label,
          reservationState: "confirmed",
        });
      const loadDetail = (
        reservationId: WorkspaceReservationId,
        label: string,
        listReservations: DotyposServiceOverrides["listReservations"]
      ) =>
        run((administration) => administration.loadReservation(reservationId), {
          getReservation: () =>
            Effect.succeed(
              Option.some({
                customer: null,
                reservation: liveBooking(label, makeCustomerId(label)),
              })
            ),
          getTables: () =>
            Effect.succeed([{ id: "table-desk", name: "Desk 4" }]),
          listReservations,
        });

      test("lists the other Workspace reservations Dotypos books on the same date", async () => {
        const reservationId = await insertBooked("same-date-own");
        const sameDateId = await insertBooked("same-date-other");

        const tableLabel = "same-date-table";
        const tableId = await insertReservation({
          customerId: makeCustomerId(tableLabel),
          details: { kind: "table", seats: 4, durationMinutes: 60 },
          fulfillmentState: "fulfilled",
          label: tableLabel,
          reservationState: "confirmed",
        });
        const listReservations = () =>
          Effect.succeed([
            liveBooking("same-date-own", makeCustomerId("same-date-own")),
            liveBooking("same-date-other", makeCustomerId("same-date-other")),
            liveBooking(tableLabel, makeCustomerId(tableLabel)),
            // A booking Workspace doesn't hold lists nothing.
            liveBooking("same-date-walk-in", makeCustomerId("walk-in")),
          ]);
        const detail = await loadDetail(
          reservationId,
          "same-date-own",
          listReservations
        );

        expect(detail?.booking).toMatchObject({
          id: bookingId("same-date-own"),
          tableName: "Desk 4",
          linkedReservation: { id: reservationId },
        });
        expect(detail?.sameDateReservations.map(({ id }) => id).sort()).toEqual(
          [sameDateId, tableId].sort()
        );
      });

      test("lists no same-date reservations when the booking is the date's only one", async () => {
        const reservationId = await insertBooked("same-date-alone");

        const detail = await loadDetail(reservationId, "same-date-alone", () =>
          Effect.succeed([
            liveBooking("same-date-alone", makeCustomerId("same-date-alone")),
          ])
        );

        expect(detail?.booking?.id).toBe(bookingId("same-date-alone"));
        expect(detail?.sameDateReservations).toEqual([]);
      });

      test("keeps the detail without same-date reservations when Dotypos can't list the date", async () => {
        const reservationId = await insertBooked("same-date-unavailable");

        const detail = await loadDetail(
          reservationId,
          "same-date-unavailable",
          () =>
            Effect.fail(
              new DotyposUnavailable({
                operation: "listReservations",
                reason: "server",
              })
            )
        );

        expect(detail?.booking?.id).toBe(bookingId("same-date-unavailable"));
        expect(detail?.sameDateReservations).toEqual([]);
      });
    });

    test("shows staff each discount's staff label, or the guest label on rows recorded before staff labels", async () => {
      const label = "discount-labels";
      const reservationId = await insertReservation({
        customerId: makeCustomerId(label),
        fulfillmentState: "fulfilled",
        label,
        reservationState: "confirmed",
      });
      const attemptId = paymentAttemptIdSchema.make(
        `attempt-${label}-${runId}`
      );
      await Effect.runPromise(
        testDatabase.db.insert(paymentAttempts).values({
          id: attemptId,
          workspaceReservationId: reservationId,
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(`order-${label}-${runId}`),
          state: "paid",
          refundState: "not_required",
          amountValue: 26_000,
          amountExponent: 2,
          currency: "CZK",
        })
      );
      const application = (input: {
        readonly sequence: number;
        readonly label: string;
        readonly staffLabel: string | null;
        readonly subtotalBeforeValue: number;
      }) => ({
        paymentAttemptId: attemptId,
        workspaceReservationId: reservationId,
        sequence: input.sequence,
        publicDiscountId: discountIdSchema.make(
          `${label}-${input.sequence}-${runId}`
        ),
        label: input.label,
        staffLabel: input.staffLabel,
        adjustment: { kind: "percentage", basisPoints: 1000 },
        productIdentity: { kind: "cowork" },
        subtotalBeforeValue: input.subtotalBeforeValue,
        subtotalBeforeExponent: 2,
        subtotalBeforeCurrency: "CZK",
        appliedAmountValue: 1_000,
        appliedAmountExponent: 2,
        appliedAmountCurrency: "CZK",
        subtotalAfterValue: input.subtotalBeforeValue - 1_000,
        subtotalAfterExponent: 2,
        subtotalAfterCurrency: "CZK",
        provenance: { source: "synthetic" },
      });
      const staffLabelled = application({
        sequence: 0,
        label: "Synthetic sale",
        staffLabel: "Syntetická akce",
        subtotalBeforeValue: 28_000,
      });
      const recordedBeforeStaffLabels = application({
        sequence: 1,
        label: "Synthetic code",
        staffLabel: null,
        subtotalBeforeValue: 27_000,
      });
      await Effect.runPromise(
        testDatabase.db
          .insert(discountApplications)
          .values([staffLabelled, recordedBeforeStaffLabels])
      );

      const detail = await run(
        (administration) => administration.loadReservation(reservationId),
        {
          getReservation: () =>
            Effect.succeed(
              Option.some({
                customer: null,
                reservation: liveBooking(label, makeCustomerId(label)),
              })
            ),
        }
      );

      expect(detail?.discounts.map((discount) => discount.label)).toEqual([
        staffLabelled.staffLabel,
        recordedBeforeStaffLabels.label,
      ]);
    });

    test("pages a customer's reservations, most recently updated first", async () => {
      const customerId = makeCustomerId("reservation-pages");
      const latest = Temporal.Instant.from("2026-10-20T10:00:00Z");
      const ids: WorkspaceReservationId[] = [];
      for (let index = 0; index < 11; index += 1) {
        ids.push(
          await insertReservation({
            customerId,
            details: openSpaceDetails,
            fulfillmentState: "fulfilled",
            label: `reservation-pages-${index}`,
            reservationState: "confirmed",
            updatedAt: latest.subtract({ hours: index }),
          })
        );
      }

      const [first, second, beyond] = await Promise.all(
        [undefined, 2, 5].map((page) =>
          run((administration) =>
            administration.loadCustomerReservations({ customerId, page })
          )
        )
      );

      expect(first).toMatchObject({ page: 1, pageCount: 2, total: 11 });
      expect(first?.items.map(({ id }) => id)).toEqual(ids.slice(0, 10));
      expect(second).toMatchObject({ page: 2, pageCount: 2, total: 11 });
      expect(second?.items.map(({ id }) => id)).toEqual(ids.slice(10));
      expect(beyond?.page).toBe(2);
    });

    test("pages no reservations for a customer without any", async () => {
      const page = await run((administration) =>
        administration.loadCustomerReservations({
          customerId: makeCustomerId("reservation-pages-none"),
        })
      );

      expect(page).toEqual({ items: [], page: 1, pageCount: 1, total: 0 });
    });

    describe("reservation lookup", () => {
      const lookupId = (label: string) => `lookup-${label}-${runId}`;
      const find = (identifier: string) =>
        run((administration) => administration.findReservationId(identifier));

      const insertLookupReservation = async (label: string) => {
        const { id, checkoutAttemptKey, checkoutSessionKey, correlationId } =
          await Effect.runPromise(
            workspaceFixtures(testDatabase.db).reservation({
              stage: {
                reservation: "confirmed",
                payment: "paid",
                fulfillment: "fulfilled",
              },
              customer: makeCustomerId(`lookup-${label}`),
              details: openSpaceDetails,
              overrides: { dotyposReservationId: bookingId(`lookup-${label}`) },
            })
          );
        reservationIds.push(id);
        return { id, checkoutAttemptKey, checkoutSessionKey, correlationId };
      };

      const insertPaymentRecords = async (
        reservationId: WorkspaceReservationId,
        label: string
      ) => {
        const attemptId = paymentAttemptIdSchema.make(
          lookupId(`${label}-attempt`)
        );
        const orderId = NexiOrderIdSchema.make(lookupId(`${label}-order`));
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: attemptId,
            workspaceReservationId: reservationId,
            provider: "nexi",
            providerOrderId: orderId,
            lastWebhookEventId: NexiWebhookEventIdSchema.make(
              lookupId(`${label}-last-webhook`)
            ),
            lastProviderOperationId: NexiOperationIdSchema.make(
              lookupId(`${label}-operation`)
            ),
            state: "paid",
            refundState: "not_required",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );
        const [application] = await Effect.runPromise(
          testDatabase.db
            .insert(discountApplications)
            .values({
              paymentAttemptId: attemptId,
              workspaceReservationId: reservationId,
              sequence: 0,
              publicDiscountId: discountIdSchema.make(
                lookupId(`${label}-discount`)
              ),
              label: "Synthetic discount",
              adjustment: { kind: "percentage", basisPoints: 1000 },
              productIdentity: { kind: "cowork" },
              subtotalBeforeValue: 32_000,
              subtotalBeforeExponent: 2,
              subtotalBeforeCurrency: "CZK",
              appliedAmountValue: 3_000,
              appliedAmountExponent: 2,
              appliedAmountCurrency: "CZK",
              subtotalAfterValue: 29_000,
              subtotalAfterExponent: 2,
              subtotalAfterCurrency: "CZK",
              provenance: { source: "promotion-code" },
            })
            .returning({ id: discountApplications.id })
        );
        const [evidence] = await Effect.runPromise(
          testDatabase.db
            .insert(legalEvidenceEvents)
            .values({
              workspaceReservationId: reservationId,
              documentKey: "terms",
              documentPath: "/terms",
              documentHash: "synthetic-hash",
              hashAlgorithm: "sha256",
              accepted: true,
              acceptedAt: Temporal.Instant.from("2026-10-01T10:00:00Z"),
              locale: "en-US",
              source: "checkout",
            })
            .returning({ id: legalEvidenceEvents.id })
        );
        // The webhook names only the order, so it reaches the attempt by it.
        const [webhook] = await Effect.runPromise(
          testDatabase.db
            .insert(webhookEvents)
            .values({
              provider: "nexi",
              eventId: NexiWebhookEventIdSchema.make(
                lookupId(`${label}-webhook`)
              ),
              providerOrderId: orderId,
              receivedAt: Temporal.Instant.from("2026-10-01T10:01:00Z"),
              state: "received",
            })
            .returning({ id: webhookEvents.id })
        );
        if (!application || !evidence || !webhook) {
          throw new Error("Lookup records were not stored.");
        }
        return {
          attemptId,
          orderId,
          applicationId: application.id,
          evidenceId: evidence.id,
          webhookId: webhook.id,
        };
      };

      test("finds a reservation by any id of its own or of its payment, discount, legal evidence, and webhook records", async () => {
        const reservation = await insertLookupReservation("found");
        const records = await insertPaymentRecords(reservation.id, "found");

        const identifiers = [
          reservation.id,
          reservation.checkoutSessionKey,
          reservation.checkoutAttemptKey,
          reservation.correlationId,
          bookingId("lookup-found"),
          records.attemptId,
          records.orderId,
          lookupId("found-last-webhook"),
          lookupId("found-operation"),
          records.applicationId,
          records.evidenceId,
          records.webhookId,
          lookupId("found-webhook"),
        ];
        const found = await Promise.all(identifiers.map(find));

        expect(found).toEqual(identifiers.map(() => reservation.id));
      });

      test("finds no reservation for an identifier nothing holds, or an empty one", async () => {
        await expect(find(lookupId("unknown"))).resolves.toBeNull();
        await expect(find("")).resolves.toBeNull();
      });

      test("finds no reservation for an identifier two reservations hold", async () => {
        const first = await insertLookupReservation("ambiguous-first");
        const second = await insertLookupReservation("ambiguous-second");
        // The second reservation's payment order carries the first's id.
        await Effect.runPromise(
          testDatabase.db.insert(paymentAttempts).values({
            id: paymentAttemptIdSchema.make(lookupId("ambiguous-attempt")),
            workspaceReservationId: second.id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(first.id),
            state: "paid",
            refundState: "not_required",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );

        await expect(find(first.id)).resolves.toBeNull();
        await expect(find(second.id)).resolves.toBe(second.id);
      });
    });
  }
);
