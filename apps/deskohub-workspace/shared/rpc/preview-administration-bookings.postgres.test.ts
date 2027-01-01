import { describe, expect, test } from "bun:test";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  accountRoleGrants,
  fioPaymentSettlements,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import { insertPreviewPaymentOrders } from "@/features/administration/preview-payment-orders.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { seedAdministratorHistory } from "./preview-administration-history.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Booking and payment details on installed previews",
  () => {
    test("opens only the issuing site's reservation, booking and stored order", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          secondCustomer,
          firstBystander,
          secondBystander,
          firstDotypos,
          secondDotypos,
          firstBookingCustomerId,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const pages = await import(
            "@/features/administration/page-data.server"
          );
          const {
            mutateReservationAccess,
            getAdministrationReservation,
            cancelAdministrationReservation,
            restoreAdministrationReservation,
            settleAdministrationReservationWithdrawal,
          } = await import("@/features/administration/actions");

          const { loadAdministrationFioMovements } = await import(
            "@/features/administration/fio-settlement-page-data.server"
          );
          const { recordFioManualRefund } = await import(
            "@/features/administration/fio-refund-action"
          );
          const seed = (first: boolean) =>
            Effect.runPromise(
              Effect.gen(function* () {
                const db = (first ? firstSuite : secondSuite).database.db;
                const { day, reservationIds } = yield* seedAdministratorHistory(
                  {
                    db,
                    provider: first ? firstDotypos : secondDotypos,
                    count: first ? 1 : 2,
                    author: (first ? firstCustomer : secondCustomer).accountId,
                    customerId: firstBookingCustomerId,
                  }
                );
                const reservationId = reservationIds[0];
                if (!reservationId)
                  throw new Error("Missing synthetic reservation");
                const visit = getCoworkReservationInterval(
                  "basic",
                  day.add({ days: 8 }).toString()
                );
                const provider = first ? firstDotypos : secondDotypos;
                const newBooking = yield* provider.service.createReservation({
                  customerId: firstBookingCustomerId,
                  tableId: provider.tableId,
                  startDate: temporalInstantToDate(
                    Temporal.Instant.from(visit.startsAt)
                  ),
                  endDate: temporalInstantToDate(
                    Temporal.Instant.from(visit.endsAt)
                  ),
                  status: "CONFIRMED",
                  seats: 1,
                });
                const aligned = yield* workspaceFixtures(db).reservation({
                  author: (first ? firstCustomer : secondCustomer).accountId,
                  customer: firstBookingCustomerId,
                  stage: {
                    reservation: "confirmed",
                    payment: "paid",
                    fulfillment: "fulfilled",
                  },
                  overrides: { dotyposReservationId: newBooking.id },
                });
                const paidId = workspaceReservationIdSchema.make(
                  crypto.randomUUID()
                );
                const payment = yield* insertPreviewPaymentOrders(db, paidId);
                const orderId = standaloneReservationOrderId(reservationId);
                const variableSymbol = "1234567890";
                const [attempt] = yield* db
                  .insert(paymentAttempts)
                  .values({
                    orderId,
                    workspaceReservationId: reservationId,
                    provider: "fio",
                    providerOrderId: variableSymbol,
                    state: "pending",
                    currency: "CZK",
                    amountValue: 14500,
                    amountExponent: 2,
                  })
                  .returning({ id: paymentAttempts.id });
                if (!attempt)
                  throw new Error("Missing synthetic incoming transfer");
                const [settlement] = yield* db
                  .insert(fioPaymentSettlements)
                  .values({
                    orderId,
                    paymentAttemptId: attempt.id,
                    accountKey: "synthetic-settlement",
                    movementId: "misdirected-transfer",
                    variableSymbol,
                    amountValue: 10000,
                    currency: "CZK",
                    bookingDate: day.toString(),
                    observedAt: Temporal.Now.instant(),
                    disposition: "discrepancy",
                    discrepancyReason: "amount_mismatch",
                  })
                  .returning({ id: fioPaymentSettlements.id });
                if (!settlement)
                  throw new Error("Missing synthetic payment discrepancy");
                return {
                  day,
                  reservationIds,
                  reservationId,
                  alignedId: aligned.id,
                  paidId,
                  orderId,
                  settlementId: settlement.id,
                  ...payment,
                };
              })
            );
          const [a, b] = await Promise.all([seed(true), seed(false)]);
          expect(a.reservationId === b.reservationId).toBe(false);
          const check = (
            application: typeof one,
            actor: typeof firstBystander,
            visitor: typeof firstCustomer,
            sibling: typeof firstBystander
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const first = application === one;
                const locale = first ? "en-US" : "cs-CZ";
                const website = actor.web(routes);
                const active = (first ? firstSuite : secondSuite).database.db;
                const own = first ? a : b;
                const other = first ? b : a;
                const here = <A>(load: () => Promise<A>) =>
                  loadInstalledPage(website, locale, load);
                const detail = () =>
                  pages.loadAdministrationReservation(own.reservationId);
                const lookup = (identifier: string) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () => getAdministrationReservation({ identifier }),
                    "/admin/reservations"
                  );
                const deny = (
                  web: typeof website,
                  load: () => Promise<unknown> = detail
                ) =>
                  loadInstalledPage(web, locale, async () => {
                    const refusal = await load().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(refusal).toBeInstanceOf(Navigation);
                  });
                const recordRefund = (settlementId: string) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () => recordFioManualRefund({ settlementId }),
                    "/admin/reservations"
                  );
                const movements = (orderId: string) =>
                  here(() => loadAdministrationFioMovements(orderId));
                const stateOf = (local: boolean) => {
                  const db = local
                    ? active
                    : (first ? secondSuite : firstSuite).database.db;
                  return db
                    .select({
                      id: fioPaymentSettlements.id,
                      disposition: fioPaymentSettlements.disposition,
                      refundedAt: fioPaymentSettlements.refundedAt,
                    })
                    .from(fioPaymentSettlements);
                };
                const cancel = (reservationId: typeof own.reservationId) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () =>
                      cancelAdministrationReservation({
                        reservationId,
                        sendCancellationEmail: false,
                      }),
                    "/admin/reservations"
                  );
                const recover = (reservationId = own.alignedId) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () =>
                      mutateReservationAccess({
                        reservationId,
                        kind: "reissue",
                      }),
                    "/admin/reservations"
                  );
                const restore = (reservationId = own.alignedId) =>
                  runCheckoutAction(
                    website,
                    locale,
                    () =>
                      restoreAdministrationReservation({
                        reservationId,
                        acknowledgeRefundedPayment: false,
                        sendRestorationEmail: false,
                      }),
                    "/admin/reservations"
                  );
                const settle = () =>
                  runCheckoutAction(
                    website,
                    locale,
                    () =>
                      settleAdministrationReservationWithdrawal({
                        reservationId: own.alignedId,
                      }),
                    "/admin/reservations"
                  );
                const bookingState = (local: boolean) => {
                  const db = local
                    ? active
                    : (first ? secondSuite : firstSuite).database.db;
                  return db
                    .select({
                      id: workspaceReservations.id,
                      state: workspaceReservations.reservationState,
                    })
                    .from(workspaceReservations)
                    .where(
                      eq(
                        workspaceReservations.id,
                        local ? own.alignedId : other.alignedId
                      )
                    );
                };
                yield* deny(website);
                expect((yield* cancel(own.alignedId)).data).toBeUndefined();
                expect(
                  (yield* recordRefund(own.settlementId)).data
                ).toBeUndefined();
                yield* active.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                yield* deny(routes.web(""));
                yield* deny(visitor.web(routes));
                yield* deny(sibling.web(routes));
                yield* deny(website, () =>
                  pages.loadAdministrationReservation(other.reservationId)
                );
                const current = yield* here(detail);
                expect(current.reservation.id).toBe(own.reservationId);
                expect(
                  yield* here(() =>
                    pages.loadAdministrationReservationBreadcrumbLabel(
                      own.reservationId,
                      locale
                    )
                  )
                ).toBeString();
                expect(
                  (yield* lookup(own.reservationId)).data?.reservationId
                ).toBe(own.reservationId);
                expect(
                  (yield* lookup(other.reservationId)).data?.reservationId ==
                    null
                ).toBe(true);
                const bookings = yield* here(
                  () =>
                    pages.loadAdministrationBookingsPage(
                      Promise.resolve({ date: own.day.toString() })
                    ).result
                );
                expect(
                  bookings.items.map((row) => row.linkedReservation?.id).sort()
                ).toEqual(own.reservationIds);
                const booking = bookings.items.find(
                  (row) => row.linkedReservation?.id === own.reservationId
                );
                if (!booking) throw new Error("Missing synthetic booking");
                const selected = yield* here(() =>
                  pages.loadAdministrationBooking(String(booking.id))
                );
                expect(selected.booking.id).toBe(booking.id);
                expect(
                  yield* here(() =>
                    pages.loadAdministrationBookingBreadcrumbLabel(
                      String(booking.id),
                      locale
                    )
                  )
                ).toBeString();

                const range = Promise.resolve({
                  from: "2001-10-01",
                  to: "2001-10-06",
                });
                const orders = yield* here(
                  () => pages.loadAdministrationOrdersPage(range).result
                );
                expect(orders.providerAvailable).toBe(false);
                expect(orders.items.map((row) => row.orderId)).toEqual([
                  NexiOrderIdSchema.make(own.nexiOrderId),
                ]);
                const ownOrder = yield* here(() =>
                  pages.loadAdministrationOrder(own.nexiOrderId)
                );
                expect(ownOrder.link?.reservationId).toBe(own.paidId);
                expect(ownOrder.provider).toBeNull();
                for (const orderId of [other.nexiOrderId, own.mockOrderId]) {
                  const unavailable = yield* here(() =>
                    pages.loadAdministrationOrder(orderId)
                  );
                  expect(unavailable.link).toBeNull();
                  expect(unavailable.providerAvailable).toBe(false);
                }
                const operations = yield* here(
                  () => pages.loadAdministrationOperationsPage(range).result
                );
                expect(operations.items).toHaveLength(0);
                expect(operations.providerAvailable).toBe(false);
                const operation = yield* here(() =>
                  pages.loadAdministrationOperation("synthetic-preview-op")
                );
                expect(operation.operation).toBeNull();
                expect(operation.providerAvailable).toBe(false);
                const untouched = yield* stateOf(false);
                expect(yield* movements(other.orderId)).toEqual([]);
                const pending = yield* movements(own.orderId);
                expect(pending.map((row) => row.id)).toEqual([
                  own.settlementId,
                ]);
                expect(pending[0]?.refundedAt).toBeNull();
                expect(
                  (yield* recordRefund(other.settlementId)).data
                ).toBeUndefined();
                expect((yield* stateOf(true))[0]?.disposition).toBe(
                  "discrepancy"
                );
                const paymentResult = yield* recordRefund(own.settlementId);
                expect(paymentResult.data?.orderId).toBe(own.orderId);
                const paidBack = yield* movements(own.orderId);
                expect(paidBack[0]?.disposition).toBe("refunded");
                const recordedAt = paidBack[0]?.refundedAt?.toString();
                expect(recordedAt).toBeString();
                expect(paymentResult.data?.refundedAt).toBe(recordedAt);
                expect((yield* recordRefund(own.settlementId)).data).toEqual(
                  paymentResult.data
                );
                expect((yield* stateOf(true))[0]?.refundedAt?.toString()).toBe(
                  recordedAt
                );
                expect(yield* stateOf(false)).toEqual(untouched);
                // The history fixture has only an hour in Dotypos for a full cowork day.
                const { getReservationRestorationErrorMessage } =
                  yield* Effect.promise(
                    () =>
                      import(
                        "@/features/administration/reservation-error-messages"
                      )
                  );
                expect((yield* cancel(own.reservationId)).data?.outcome).toBe(
                  "cancelled"
                );
                const mismatch = yield* restore(own.reservationId);
                expect(mismatch.data).toBeUndefined();
                expect(mismatch.serverError).toBe(
                  getReservationRestorationErrorMessage(
                    "changed_in_dotypos",
                    locale
                  )
                );
                const otherBefore = yield* bookingState(false);
                expect((yield* cancel(other.alignedId)).data).toBeUndefined();
                expect((yield* bookingState(true))[0]?.state).toBe("confirmed");
                expect((yield* settle()).data).toBeUndefined();
                const cancelled = yield* cancel(own.alignedId);
                expect(cancelled.data?.outcome).toBe("cancelled");
                expect((yield* bookingState(true))[0]?.state).toBe("cancelled");
                expect(yield* bookingState(false)).toEqual(otherBefore);
                const restored = yield* restore();
                expect(restored.data?.outcome).toBe("restored");
                expect(restored.data?.access).toBe("issued");
                expect((yield* recover(other.alignedId)).data).toBeUndefined();
                const refreshed = yield* recover();
                expect(refreshed.data?.grantState).toBe("issued");
                expect((yield* bookingState(true))[0]?.state).toBe("confirmed");
                expect(yield* bookingState(false)).toEqual(otherBefore);
                yield* active
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* deny(website);
                yield* deny(website, () =>
                  pages.loadAdministrationOrder(own.nexiOrderId)
                );
                expect((yield* lookup(own.reservationId)).data).toBeUndefined();
                yield* deny(website, () =>
                  loadAdministrationFioMovements(own.orderId)
                );
                expect((yield* cancel(own.alignedId)).data).toBeUndefined();
                expect((yield* restore()).data).toBeUndefined();
                expect((yield* recover()).data).toBeUndefined();
                expect((yield* settle()).data).toBeUndefined();
                expect(
                  (yield* recordRefund(own.settlementId)).data
                ).toBeUndefined();
              })
            );
          await check(one, firstBystander, firstCustomer, secondBystander);
          await check(two, secondBystander, secondCustomer, firstBystander);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
