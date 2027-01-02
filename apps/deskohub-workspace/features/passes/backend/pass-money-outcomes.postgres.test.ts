import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  type NexiMoneyAnswer,
  nexiAnswering,
  nexiMoneyAnswers,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-order-answers.test-utils";
import {
  PaymentProviderError,
  PaymentProviders,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import { PaymentAttemptRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { PaymentRefundRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import { makeEntryPackOrderPaymentHandler } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-order-payment-handler";
import { reconcilePassPurchases } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceTransaction,
} from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  customerAccounts,
  entryPackGiftInvitations,
  orders,
  passPurchases,
  paymentAttempts,
  webhookEvents,
} from "@/db/schema";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { OrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentProvidersFromNexi } from "@/features/checkout/backend/payment/payment-providers";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { orderIdSchema } from "@/features/order";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { currencyCZK } from "@/shared/money/currencies";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "../pass-offer";
import { settlePassPurchase } from "./entry-pack-settlement";
import { recordUnlimitedPassOrder } from "./unlimited-pass-orders";

const testDatabase = process.env.WORKSPACE_TEST_DATABASE_URL
  ? await createWorkspacePostgresSuiteDatabase("pass_money_outcomes")
  : null;
afterAll(async () => {
  await testDatabase?.close();
});

type Product = "entry-pack" | "unlimited";
const products: readonly Product[] = ["entry-pack", "unlimited"];

/** What the job makes of a pass payment, by what Nexi holds of its money. */
type Outcome =
  | "granted"
  | "ended"
  | "not_captured"
  | "mismatch"
  | "partly_refunded";

const cells: readonly (readonly [NexiMoneyAnswer, Outcome])[] = [
  ["declined", "ended"],
  ["cancelled by the customer", "ended"],
  ["declined, then cancelled by the customer", "ended"],
  ["without operations", "ended"],
  ["of an unknown result", "not_captured"],
  ["of an unknown type", "not_captured"],
  ["authorized", "not_captured"],
  ["captured", "granted"],
  ["with a refund pending", "granted"],
  ["partly captured", "mismatch"],
  ["voided", "ended"],
  ["voided after capture", "ended"],
  ["refunded", "ended"],
  ["refunded before settlement", "ended"],
  ["partly refunded", "partly_refunded"],
  ["refunded by an unknown amount", "partly_refunded"],
  ["wrong amount", "mismatch"],
  ["wrong amount, refunded", "ended"],
];

const staffStatuses: Partial<Record<string, Outcome>> = {
  workspace_money_not_captured: "not_captured",
  workspace_payment_mismatch: "mismatch",
  workspace_payment_partly_refunded: "partly_refunded",
};

/** One Dotypos for every test, with a desk for each pass. */
const desks = Array.from({ length: 100 }, (_, index) =>
  Schema.decodeUnknownSync(DotyposTableSchema)({
    id: String(100 + index),
    _cloudId: "1",
    display: true,
    enabled: true,
    name: `Synthetic reserved desk ${index}`,
    seats: "1",
    tags: ["cowork:reserved-desk"],
  })
);
const dotypos = makeInMemoryDotypos({ tables: desks });
const price = currencyCZK(35_000);
const date = (day: Temporal.PlainDate) =>
  plainDateStringSchema.make(day.toString());

describe.skipIf(!testDatabase)(
  "what the job makes of a pass's card payment, on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      Effect.runPromise(effect);
    const unusedDesks = [...desks];
    const inTransaction = <A, E>(
      effect: Effect.Effect<A, E, WorkspaceDatabase | WorkspaceTransaction>
    ) =>
      Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(effect)
      ).pipe(Effect.provide(testDatabase.layer));

    const insertAttempt = async (
      orderId: typeof orders.$inferSelect.id,
      state: "pending" | "failed",
      createdAt: Temporal.Instant
    ) => {
      const id = paymentAttemptIdSchema.make(crypto.randomUUID());
      await run(
        db.insert(paymentAttempts).values({
          id,
          orderId,
          provider: "nexi",
          providerOrderId: `order-${id}`,
          securityToken: "synthetic-token",
          providerOrderCreatedAt: createdAt,
          state,
          failureCode: state === "failed" ? "nexi_payment_declined" : null,
          amountValue: price.value,
          amountExponent: price.exponent,
          currency: price.currency,
          createdAt,
          updatedAt: createdAt,
        })
      );
      return id;
    };

    /** A pass whose card payment is still open, or ended after a decline. */
    const insertPass = async (
      product: Product,
      state: "pending" | "failed",
      isGift = false
    ) => {
      const desk = unusedDesks.pop();
      assert(desk);
      const now = Temporal.Now.instant().round("millisecond");
      const orderId = orderIdSchema.make(crypto.randomUUID());
      const buyerId = customerAccountIdSchema.make(crypto.randomUUID());
      const holderId = isGift
        ? customerAccountIdSchema.make(crypto.randomUUID())
        : buyerId;
      const customerId = DotyposCustomerIdSchema.make(`customer-${buyerId}`);
      const holderCustomerId = isGift
        ? DotyposCustomerIdSchema.make(`customer-${holderId}`)
        : customerId;
      await run(
        db
          .insert(customerAccounts)
          .values([...new Set([buyerId, holderId])].map((id) => ({ id })))
      );
      const start = getCurrentWorkspaceDate(now).add({ days: 10 });
      if (product === "unlimited") {
        await run(
          inTransaction(
            recordUnlimitedPassOrder({
              orderId,
              locale: "en-US",
              buyer: { accountId: buyerId, customerId },
              holder: { accountId: holderId, customerId: holderCustomerId },
              createdAt: now,
              selection: { startDate: date(start), tier: "reserved-desk" },
              quote: {
                product: { kind: "unlimited", tier: "reserved-desk" },
                discountableSubtotal: price,
                discountedSubtotal: price,
                totalDiscount: currencyCZK(0),
                discounts: [],
              },
              days: Array.from({ length: unlimitedPassDays }, (_, offset) => ({
                serviceDate: date(start.add({ days: offset })),
                tableId: desk.id,
              })),
            })
          )
        );
      } else {
        const insertOrder = db.insert(orders).values({
          id: orderId,
          kind: "pass-purchase",
          dotyposCustomerId: customerId,
          paymentState: "not_started",
          fulfillmentState: "not_started",
        });
        await run(
          inTransaction(
            Effect.andThen(
              insertOrder,
              db.insert(passPurchases).values({
                id: orderId,
                buyerAccountId: buyerId,
                holderAccountId: holderId,
                product,
                tier: "open-space",
                entryCount: 5,
                status: "pending_payment",
                validFrom: date(getCurrentWorkspaceDate(now)),
                validUntil: date(
                  getCurrentWorkspaceDate(now).add({ days: 60 })
                ),
                quote: {
                  product: { kind: "entry-pack", tier: "open-space", size: 5 },
                  discountableSubtotal: price,
                  discountedSubtotal: price,
                  totalDiscount: currencyCZK(0),
                  discounts: [],
                },
                locale: "en-US",
                createdAt: now,
              })
            )
          )
        );
      }
      const attemptId = await insertAttempt(orderId, state, now);
      await run(
        db
          .update(orders)
          .set({
            paymentState: state,
            activePaymentAttemptId: attemptId,
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
      );
      await run(
        settlePassPurchase(orderId).pipe(Effect.provide(testDatabase.layer))
      );
      return { orderId, attemptId, now };
    };
    type Pass = Awaited<ReturnType<typeof insertPass>>;

    /** Nexi reported on the payment, but Workspace couldn't settle it. */
    const insertUnsettledNotification = async (
      attemptId: string,
      receivedAt: Temporal.Instant
    ) => {
      const eventId = crypto.randomUUID();
      await run(
        db.insert(webhookEvents).values({
          provider: "nexi",
          eventId,
          providerOrderId: `order-${attemptId}`,
          receivedAt,
          state: "failed",
          errorCode: "provider_unavailable",
        })
      );
    };

    /** Runs the job as Nexi answers now, for the given pass only. */
    const makeJob = (pass: Pass) => {
      const answers = new Map<string, NexiMoneyAnswer>();
      const asked: string[] = [];
      const fulfilled: string[] = [];
      const analytics = recordCheckoutAnalytics();
      let dotyposFails = false;
      const services = Layer.mergeAll(
        testDatabase.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.succeed(DotyposService, {
          ...dotypos.service,
          getTables: () =>
            dotyposFails
              ? Effect.die("The synthetic Dotypos is down.")
              : dotypos.service.getTables(),
        }),
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(testDatabase.layer)
        ),
        PaymentAttemptRepository.Default.pipe(
          Layer.provide(testDatabase.layer)
        ),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        }),
        Layer.mock(AccountingDocumentSnapshots, {}),
        PublishedPaymentDocumentsLive,
        analytics.layer,
        Layer.effect(
          PaymentProviders,
          Effect.map(PaymentProviders, (providers) => ({
            ...providers,
            forAttempt: (provider) => {
              const nexi = providers.forAttempt(provider);
              const answered = <A>(
                { providerOrderId }: { readonly providerOrderId: string },
                answer: Effect.Effect<A, PaymentProviderError>
              ) =>
                Effect.suspend(() => {
                  asked.push(providerOrderId);
                  return answers.has(providerOrderId)
                    ? answer
                    : Effect.fail(
                        new PaymentProviderError({
                          message: "The synthetic provider did not answer.",
                        })
                      );
                });
              return {
                ...nexi,
                verify: (input) => answered(input, nexi.verify(input)),
                lookup: (input) => answered(input, nexi.lookup(input)),
              };
            },
          }))
        ).pipe(
          Layer.provide(PaymentProvidersFromNexi),
          Layer.provide(
            nexiAnswering(
              (providerOrderId) =>
                nexiMoneyAnswers[answers.get(providerOrderId) ?? "declined"]
            )
          )
        )
      );
      const handlers = Layer.effect(
        OrderPaymentHandlers,
        Effect.map(
          makeEntryPackOrderPaymentHandler((orderId) =>
            Effect.sync(() => {
              if (orderId === pass.orderId) fulfilled.push(orderId);
            })
          ),
          (handler) =>
            OrderPaymentHandlers.make({ "pass-purchase": handler }, () =>
              Effect.succeed("pass-purchase")
            )
        )
      ).pipe(Layer.provide(services));
      const layer = Layer.mergeAll(
        ProviderPaymentFinalizationService.Default,
        PaymentRefundService.Default.pipe(
          Layer.provide(PaymentRefundRepository.Default)
        )
      ).pipe(Layer.provideMerge(Layer.merge(services, handlers)));
      return {
        analyticsMessages: analytics.messages,
        fulfilled,
        failDotypos: (fails: boolean) => {
          dotyposFails = fails;
        },
        timesAsked: (attemptId: string) =>
          asked.filter((id) => id === `order-${attemptId}`).length,
        at: async (
          now: Temporal.Instant,
          answer: NexiMoneyAnswer | "unavailable"
        ) => {
          const providerOrderId = `order-${pass.attemptId}`;
          if (answer === "unavailable") answers.delete(providerOrderId);
          else answers.set(providerOrderId, answer);
          await run(
            reconcilePassPurchases({ now, limit: 200 }).pipe(
              Effect.provide(layer)
            )
          );
        },
      };
    };

    const read = async ({ orderId }: Pass) => {
      const [row] = await run(
        db
          .select({ order: orders, purchase: passPurchases })
          .from(orders)
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .where(eq(orders.id, orderId))
      );
      assert(row);
      const attempts = await run(
        db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, orderId))
      );
      return { ...row, attempts };
    };

    const readOutcome = async (pass: Pass): Promise<Outcome | string> => {
      const { order, purchase, attempts } = await read(pass);
      const attempt = attempts.find(({ id }) => id === pass.attemptId);
      assert(attempt);
      if (order.paymentState === "paid") return "granted";
      const staff = staffStatuses[attempt.lastProviderStatus ?? ""];
      if (staff) return staff;
      return order.paymentState !== "pending" && purchase.status === "void"
        ? "ended"
        : order.paymentState;
    };

    for (const product of products) {
      describe(product, () => {
        for (const [money, outcome] of cells) {
          test(`${money}, on a pass that ended after a declined card: ${outcome}`, async () => {
            const pass = await insertPass(product, "failed");
            await insertUnsettledNotification(
              pass.attemptId,
              pass.now.add({ minutes: 1 })
            );
            const job = makeJob(pass);
            await job.at(pass.now.add({ minutes: 6 }), money);
            expect(await readOutcome(pass)).toBe(outcome);
            expect(
              job.analyticsMessages.map(({ event, properties }) => [
                event,
                properties.revenue,
                properties.$process_person_profile,
                "reservation_id" in properties,
                "payment_attempt_id" in properties,
              ])
            ).toEqual(
              outcome === "granted"
                ? [["payment completed", 350, false, false, false]]
                : []
            );
          });

          test(`${money}, on a pass that still waits for its payment: ${outcome}`, async () => {
            const pass = await insertPass(product, "pending");
            const job = makeJob(pass);
            await job.at(pass.now.add({ minutes: 31 }), money);
            expect(await readOutcome(pass)).toBe(outcome);
            let expectedEvent: string | undefined;
            if (outcome === "granted") expectedEvent = "payment completed";
            else if (
              money === "declined" ||
              money === "voided" ||
              money === "voided after capture" ||
              money === "refunded" ||
              money === "refunded before settlement"
            ) {
              expectedEvent = "payment failed";
            } else if (
              money === "cancelled by the customer" ||
              money === "declined, then cancelled by the customer"
            ) {
              expectedEvent = "payment abandoned";
            }
            expect(
              job.analyticsMessages.map(({ event, properties }) => [
                event,
                properties.revenue,
                properties.$process_person_profile,
                "reservation_id" in properties,
                "payment_attempt_id" in properties,
              ])
            ).toEqual(
              expectedEvent ? [[expectedEvent, 350, false, false, false]] : []
            );
          });
        }

        for (const isGift of [false, true]) {
          test(`${isGift ? "a gifted" : "the buyer's own"} pass is granted once Nexi answers about the second card try`, async () => {
            const pass = await insertPass(product, "failed", isGift);
            await insertUnsettledNotification(
              pass.attemptId,
              pass.now.add({ minutes: 1 })
            );
            const job = makeJob(pass);
            await job.at(pass.now.add({ minutes: 6 }), "unavailable");
            await job.at(pass.now.add({ hours: 72 }), "unavailable");
            expect(await readOutcome(pass)).toBe("ended");

            const answeredAt = pass.now.add({ hours: 73 });
            await job.at(answeredAt, "captured");
            const { order, purchase, attempts } = await read(pass);
            expect(order.paymentState).toBe("paid");
            expect(attempts).toMatchObject([
              { state: "paid", refundState: "not_required" },
            ]);
            expect(job.fulfilled).toEqual([pass.orderId]);
            if (product === "entry-pack") {
              expect(purchase.status).toBe("active");
              const invitations = await run(
                db
                  .select()
                  .from(entryPackGiftInvitations)
                  .where(eq(entryPackGiftInvitations.orderId, pass.orderId))
              );
              expect(invitations).toHaveLength(isGift ? 1 : 0);
            }
          });
        }

        test("a page the customer had replaced is refunded when it turns out paid", async () => {
          const pass = await insertPass(product, "failed");
          const current = await insertAttempt(pass.orderId, "failed", pass.now);
          await run(
            db
              .update(orders)
              .set({ activePaymentAttemptId: current })
              .where(eq(orders.id, pass.orderId))
          );
          await insertUnsettledNotification(
            pass.attemptId,
            pass.now.add({ minutes: 1 })
          );
          const job = makeJob(pass);
          await job.at(pass.now.add({ minutes: 6 }), "captured");
          const { order, attempts } = await read(pass);
          expect(order).toMatchObject({
            paymentState: "failed",
            activePaymentAttemptId: current,
          });
          expect(
            attempts.find(({ id }) => id === pass.attemptId)
          ).toMatchObject({ state: "paid", refundState: "required" });
          expect(job.fulfilled).toEqual([]);
          expect(job.analyticsMessages).toEqual([]);
        });

        test("an ended card without a notification gets a single follow-up after a day", async () => {
          const pass = await insertPass(product, "failed");
          const job = makeJob(pass);
          await job.at(pass.now.add({ hours: 23 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(0);
          await job.at(pass.now.add({ hours: 25 }), "declined");
          await job.at(pass.now.add({ hours: 49 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(1);
        });

        test("Nexi is asked once about a payment it answers as unpaid, and again after a newer notification", async () => {
          const pass = await insertPass(product, "failed");
          await insertUnsettledNotification(
            pass.attemptId,
            pass.now.add({ minutes: 1 })
          );
          const job = makeJob(pass);
          await job.at(pass.now.add({ minutes: 6 }), "declined");
          await job.at(pass.now.add({ hours: 2 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(1);

          await insertUnsettledNotification(
            pass.attemptId,
            pass.now.add({ hours: 3 })
          );
          await job.at(pass.now.add({ hours: 4 }), "captured");
          expect(await readOutcome(pass)).toBe("granted");
        });

        test("new evidence bypasses a completed claim but concurrent sweeps share the next claim", async () => {
          const pass = await insertPass(product, "failed");
          const job = makeJob(pass);
          const checked = pass.now.add({ hours: 25 });
          await job.at(checked, "authorized");
          await insertUnsettledNotification(
            pass.attemptId,
            checked.add({ minutes: 1 })
          );
          await job.at(checked.add({ minutes: 2 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(1);
          await Promise.all([
            job.at(checked.add({ minutes: 3 }), "unavailable"),
            job.at(checked.add({ minutes: 3 }), "unavailable"),
          ]);
          expect(job.timesAsked(pass.attemptId)).toBe(2);
          await job.at(checked.add({ minutes: 4 }), "captured");
          expect(job.timesAsked(pass.attemptId)).toBe(2);
          await job.at(checked.add({ minutes: 8 }), "captured");
          expect(await readOutcome(pass)).toBe("granted");
        });

        test("after a week only fresh failed notifications trigger an ordinary ended-card check", async () => {
          const pass = await insertPass(product, "failed");
          const job = makeJob(pass);
          await job.at(pass.now.add({ hours: 168 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(0);
          await insertUnsettledNotification(
            pass.attemptId,
            pass.now.add({ hours: 169 })
          );
          await job.at(pass.now.add({ hours: 170 }), "unavailable");
          await job.at(pass.now.add({ hours: 338 }), "declined");
          expect(job.timesAsked(pass.attemptId)).toBe(1);
        });

        test("held money on an old pass stays eligible hourly until captured", async () => {
          const pass = await insertPass(product, "failed");
          const job = makeJob(pass);
          await job.at(pass.now.add({ hours: 25 }), "authorized");
          await job.at(pass.now.add({ hours: 240 }), "unavailable");
          await job.at(pass.now.add({ hours: 240, minutes: 30 }), "captured");
          expect(job.timesAsked(pass.attemptId)).toBe(2);
          await job.at(pass.now.add({ hours: 241 }), "captured");
          expect(await readOutcome(pass)).toBe("granted");
        });

        test("staff's notice goes away once Nexi returned the money", async () => {
          const pass = await insertPass(product, "failed");
          await insertUnsettledNotification(
            pass.attemptId,
            pass.now.add({ minutes: 1 })
          );
          const job = makeJob(pass);
          await job.at(pass.now.add({ minutes: 6 }), "partly refunded");
          expect(await readOutcome(pass)).toBe("partly_refunded");
          await job.at(pass.now.add({ minutes: 60 }), "refunded");
          expect(job.timesAsked(pass.attemptId)).toBe(1);
          await job.at(pass.now.add({ minutes: 70 }), "refunded");
          expect(job.timesAsked(pass.attemptId)).toBe(2);
          expect(await readOutcome(pass)).toBe("ended");
        });
      });
    }

    test("an Unlimited pass isn't granted when its money goes back while its days are booked again", async () => {
      const pass = await insertPass("unlimited", "failed");
      await insertUnsettledNotification(
        pass.attemptId,
        pass.now.add({ minutes: 1 })
      );
      const job = makeJob(pass);
      job.failDotypos(true);
      await job.at(pass.now.add({ minutes: 6 }), "captured").catch(() => {});
      expect((await read(pass)).attempts).toMatchObject([{ state: "paid" }]);

      job.failDotypos(false);
      await job.at(pass.now.add({ minutes: 12 }), "unavailable");
      expect((await read(pass)).order.paymentState).toBe("failed");
      await job.at(pass.now.add({ minutes: 18 }), "refunded");

      const { order, purchase, attempts } = await read(pass);
      expect(order.paymentState).toBe("failed");
      expect(purchase.status).toBe("void");
      expect(attempts).toMatchObject([
        { state: "paid", refundState: "refunded", refundedAmountValue: 35_000 },
      ]);
      expect(job.fulfilled).toEqual([]);
      expect(job.analyticsMessages).toEqual([]);
    });

    test.each([
      ["partly refunded", 5_000],
      ["refunded by an unknown amount", null],
    ] as const)(
      "an Unlimited pass isn't granted when its payment is %s while its days are booked again",
      async (money, refundedAmountValue) => {
        const pass = await insertPass("unlimited", "failed");
        await insertUnsettledNotification(
          pass.attemptId,
          pass.now.add({ minutes: 1 })
        );
        const job = makeJob(pass);
        job.failDotypos(true);
        await job.at(pass.now.add({ minutes: 6 }), "captured").catch(() => {});
        expect((await read(pass)).attempts).toMatchObject([{ state: "paid" }]);

        job.failDotypos(false);
        await job.at(pass.now.add({ minutes: 12 }), money);

        // Staff owe the rest, which stays on their refund list until it's back.
        const { order, purchase, attempts } = await read(pass);
        expect(order.paymentState).toBe("failed");
        expect(purchase.status).toBe("void");
        expect(attempts).toMatchObject([
          {
            state: "paid",
            refundState: "required",
            refundTargetValue: 35_000,
            refundedAmountValue,
          },
        ]);
        expect(job.fulfilled).toEqual([]);
        expect(job.analyticsMessages).toEqual([]);
      }
    );
  }
);
