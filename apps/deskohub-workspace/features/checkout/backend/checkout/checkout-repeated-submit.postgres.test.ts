import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { ExternalAPIError, NetworkError, NexiService } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { deriveCheckoutSessionKeys } from "@deskohub/workspace-backend/features/checkout/backend/checkout-lookup-keys";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { eq } from "drizzle-orm";
import { Deferred, Effect, Layer, Schema } from "effect";
import { paymentAttempts } from "@/db/schema";
import { makeCustomerAccountSections } from "@/features/account/backend/customer-account-sections.test-utils";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { checkoutSessionIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import { recordCheckoutAnalytics } from "../analytics/checkout-analytics.service.mock";
import { FioPollWake } from "../fio/fio-poll-wake.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { withReservationPaymentHandlers } from "../payment/order-payment-handlers.test-utils";
import { PaymentProvidersFromNexi } from "../payment/payment-providers";
import { AttemptPromotionCodesRepository } from "../repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { CheckoutService } from "./checkout.service";
import { CheckoutPricingService } from "./checkout-pricing.service";
import { paymentPricingFrom } from "./checkout-pricing.service.mock";
import { buildSignedPayState, sealPayState } from "./pay-state";
import { payableCheckoutFromReservations } from "./payable-checkout.service";
import { PaymentPageProviderStatus } from "./payment-page-provider-status";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const details = { entryTier: "open-space", coffee: true } as const;
const quote = buildCoworkReservationQuote(details);
const commitment = makeDiscountCommitment({
  product: { kind: "cowork", tier: details.entryTier },
  firstServiceDate: "2099-01-01",
  applications: [],
});
const reservationData = Schema.decodeSync(
  normalizedCoworkReservationOrderSchema
)({
  kind: "cowork",
  ...details,
  date: "2099-01-01",
  name: "Ada Lovelace",
  email: testEmailAddress("repeated-submit"),
  phone: "+420700000000",
  billing: { purpose: "personal", invoice: "none" },
});

// A client that never heard the answer to its submit (the app closed, the
// connection dropped) still has the signed checkout, and may submit it again.
describe.skipIf(!testDatabase)(
  "submitting one held order more than once, on Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const created: WorkspaceReservationId[] = [];

    afterAll(async () => {
      for (const statement of [
        "update workspace_reservations set active_payment_attempt_id = null where id = any($1)",
        // Snapshots may only be deleted once their attempt is terminal.
        "update payment_attempts set state = 'expired', failure_code = 'synthetic_cleanup', refund_state = 'not_required', refund_target_value = null where workspace_reservation_id = any($1)",
        "delete from accounting_document_snapshots where workspace_reservation_id = any($1)",
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        "delete from workspace_reservations where id = any($1)",
      ]) {
        await testDatabase.pool.query(statement, [created]);
      }
    });

    const repositories = Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      PaymentAttemptRepository.Default,
      LatePaymentRecoveryRepository.Default,
      AttemptPromotionCodesRepository.Default,
      QrPaymentRepository.Default,
      testAccountingStorage(
        testDatabase.layer,
        AccountingSnapshotKeyService.Default
      )
    ).pipe(Layer.provideMerge(testDatabase.layer));
    const stored = Layer.provideMerge(
      PaymentLifecycleRepository.Default,
      repositories
    );

    const attemptsOf = (id: WorkspaceReservationId) =>
      db
        .select()
        .from(paymentAttempts)
        .where(eq(paymentAttempts.workspaceReservationId, id))
        .pipe(Effect.runPromise);

    /** A held, unpaid order, its signed checkout and a provider that counts its pages. */
    const heldCheckout = async ({
      signedIn = true,
      creatingPage = () => Effect.void,
    }: {
      readonly signedIn?: boolean;
      /** Runs while the provider creates its nth page. */
      readonly creatingPage?: (
        page: number
      ) => Effect.Effect<void, NetworkError>;
    } = {}) => {
      const checkoutSessionId = checkoutSessionIdSchema.make(
        crypto.randomUUID()
      );
      const keys = await deriveCheckoutSessionKeys(checkoutSessionId).pipe(
        Effect.provide(TestSealedStateKeys),
        Effect.runPromise
      );
      const held = await workspaceFixtures(db)
        .reservation({
          stage: { reservation: "held" },
          details: { kind: "cowork", ...details },
          overrides: {
            checkoutSessionKey: requireValue(
              keys.accepted[0],
              "checkout session key"
            ),
          },
        })
        .pipe(Effect.runPromise);
      created.push(held.id);
      const payStateToken = await buildSignedPayState({
        locale: "en-US",
        reservation: reservationData,
        quote,
        orderId: held.id,
        bookedAt: instantStringSchema.make(held.createdAt.toString()),
        holdExpiresAt: instantStringSchema.make(
          requireValue(held.reservationHoldExpiresAt, "hold").toString()
        ),
        checkoutSessionId,
        ttlMilliseconds: 10 * 60 * 1000,
      }).pipe(
        Effect.flatMap(sealPayState),
        Effect.provide(TestSealedStateKeys),
        Effect.runPromise
      );

      const providerOrders: string[] = [];
      const createHostedPaymentPage = mock<
        typeof NexiService.Service.createHostedPaymentPage
      >((input) =>
        Effect.suspend(() => {
          providerOrders.push(input.orderId);
          const page = providerOrders.length;
          return creatingPage(page).pipe(
            Effect.as({
              orderId: input.orderId,
              securityToken: `token-${page}`,
              hostedPage: `https://payments.example.test/${held.id}/${page}`,
            })
          );
        })
      );
      const layer = CheckoutService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeCustomerAccountSections({
              session: signedIn ? {} : null,
              exclusiveLock: true,
            }).layer,
            Layer.mock(SavedCardContractRepository, {}),
            Layer.mock(
              CheckoutPricingService,
              paymentPricingFrom((input) =>
                Effect.succeed({ quote: input.quote, commitment })
              )
            ),
            Layer.mock(DotyposService, {
              getReservationStatus: () => Effect.succeed("NEW" as const),
              updateReservation: () => Effect.void,
            }),
            PaymentProvidersFromNexi.pipe(
              Layer.provide(
                Layer.mock(NexiService, {
                  createHostedPaymentPage,
                  // Nexi knows no order before its page exists.
                  getOrder: () =>
                    Effect.fail(
                      new ExternalAPIError({
                        service: "Nexi",
                        operation: "getOrder",
                        statusCode: 404,
                      })
                    ),
                })
              )
            ),
            CoworkPassesReleaseGate.fromDecision(false),
            Layer.mock(PaymentPageProviderStatus, {
              observe: () => Effect.succeed("no_activity" as const),
            }),
            Layer.mock(FioPollWake, { wake: () => Effect.void }),
            Layer.mock(ReservationFulfillment, { run: () => Effect.void }),
            recordCheckoutAnalytics().layer,
            Layer.mock(LegalEvidenceEventRepository, {
              recordMany: () => Effect.void,
            }),
            TestSealedStateKeys,
            stored
          ).pipe(withReservationPaymentHandlers, (services) =>
            payableCheckoutFromReservations.pipe(Layer.provideMerge(services))
          )
        )
      );
      const submit = Effect.flatMap(CheckoutService, (service) =>
        service.createHostedPaymentCheckout(
          {
            payStateToken,
            legalConsent: true,
            documents: getPublishedPaymentDocuments("en-US", false),
            earlyPerformanceConsent: true,
          },
          "en-US"
        )
      );
      const run = <A, E>(effect: Effect.Effect<A, E, CheckoutService>) =>
        effect.pipe(Effect.provide(layer), Effect.runPromise);
      return {
        id: held.id,
        submit: () => run(submit),
        /** Presses Pay twice at once. */
        submitTwice: () =>
          run(
            Effect.all([Effect.exit(submit), Effect.exit(submit)], {
              concurrency: 2,
            })
          ),
        providerOrders,
      };
    };

    test("returns the payment that is open already", async () => {
      const checkout = await heldCheckout();

      const first = await checkout.submit();
      const again = [await checkout.submit(), await checkout.submit()];

      expect(first).toMatchObject({ status: "redirect" });
      expect(again).toEqual([first, first]);
      expect(checkout.providerOrders).toHaveLength(1);
      expect(await attemptsOf(checkout.id)).toHaveLength(1);
    });

    test("opens the same payment when its page was never created", async () => {
      const checkout = await heldCheckout({
        creatingPage: (page) =>
          page === 1
            ? Effect.fail(new NetworkError({ message: "The answer was lost" }))
            : Effect.void,
      });

      await expect(checkout.submit()).rejects.toMatchObject({
        _tag: "CheckoutError",
      });
      const [attempt] = await attemptsOf(checkout.id);
      expect(await checkout.submit()).toMatchObject({ status: "redirect" });

      // The provider is asked for the same order again, not for another one.
      expect(new Set(checkout.providerOrders).size).toBe(1);
      expect(await attemptsOf(checkout.id)).toMatchObject([
        { id: requireValue(attempt, "attempt").id },
      ]);
    });

    test.each([
      ["a signed-in account", true],
      ["a checkout without an account", false],
    ] as const)(
      "two submits at once start one payment: %s",
      async (_, signedIn) => {
        const secondSubmitted = Deferred.makeUnsafe<void>();
        const checkout = await heldCheckout({
          signedIn,
          // Both are under way before the first page exists.
          creatingPage: () =>
            Deferred.await(secondSubmitted).pipe(
              Effect.timeoutOption("300 millis"),
              Effect.asVoid
            ),
        });

        await checkout.submitTwice();

        expect(checkout.providerOrders).toHaveLength(1);
        const attempts = await attemptsOf(checkout.id);
        expect(attempts).toHaveLength(1);
        // Whatever the second heard, the next submit has the one payment.
        expect(await checkout.submit()).toMatchObject({
          redirectUrl: requireValue(attempts[0], "attempt").providerRedirectUrl,
        });
        expect(checkout.providerOrders).toHaveLength(1);
      }
    );

    test("starts nothing once the payment went through", async () => {
      const checkout = await heldCheckout();
      await checkout.submit();
      const [attempt] = await attemptsOf(checkout.id);
      await Effect.flatMap(PaymentLifecycleRepository, (payments) =>
        payments.markPaid({
          id: requireValue(attempt, "attempt").id,
          orderId: standaloneReservationOrderId(checkout.id),
          paidAt: Temporal.Now.instant(),
        })
      ).pipe(Effect.provide(stored), Effect.runPromise);

      const again = await checkout.submit();

      expect(again).not.toHaveProperty(
        "redirectUrl",
        expect.stringContaining("payments.example.test")
      );
      expect(checkout.providerOrders).toHaveLength(1);
      expect(await attemptsOf(checkout.id)).toMatchObject([{ state: "paid" }]);
    });
  }
);
