import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCustomerIdSchema,
  DotyposRejected,
  type DotyposReservationId,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email";
import {
  ExternalAPIError,
  NetworkError,
  NexiContractIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerDotyposAdapter } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { makePaymentSubmitDocumentEvidence } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { beginUnlimitedPassChange } from "@deskohub/workspace-backend/features/passes/admin/begin-unlimited-pass-change";
import { PassReservationCanceller } from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import {
  reconcilePassPurchases,
  reconcileUnlimitedPassReleases,
} from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { readUnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal";
import {
  cancelSessionUnlimitedAutoRenewal,
  stopUnlimitedAutoRenewal,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management";
import { runUnlimitedAutoRenewalReminders } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-reminders";
import { listUnlimitedAutoRenewals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import { runUnlimitedRenewalFailureNotices } from "@deskohub/workspace-backend/features/passes/backend/unlimited-renewal-failure-notices";
import { runScheduledUnlimitedRenewals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-scheduled-renewals";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  defaultReservationBillingSelection,
  type ReservationBillingSelection,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { and, eq, isNull } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  customerAccounts,
  entryPackGiftInvitations,
  invoices,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedRenewalAgreements,
  workspaceReservations,
} from "@/db/schema";
import { authUser } from "@/db/schema/auth";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import {
  signedInAuthentication,
  testSessionProfile,
} from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  accountingSnapshotKeyIdSchema,
  workspaceAccountingSupplier,
} from "@/features/accounting/accounting-document-snapshot";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { AccountingRecordUnavailable } from "@/features/accounting/backend/sealed-accounting-json";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "@/features/checkout/backend/analytics/checkout-analytics.service";
import { silentCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { OrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "@/features/checkout/backend/payment/payment-provider";
import { PaymentProvidersFromNexi } from "@/features/checkout/backend/payment/payment-providers";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import { DiscountService } from "@/features/discounts/discount.service";
import { m } from "@/features/i18n";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { orderIdSchema } from "@/features/order";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { sealedStateKeyIdSchema } from "@/shared/backend/sealed-state-keys.service";
import { currencyCZK } from "@/shared/money/currencies";
import { waitForPostgresLockWaiter } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { completePassChange } from "../admin/complete-pass-change";
import { unlimitedPassDays } from "../pass-offer";
import { passPurchaseQuoteCodec } from "../pass-purchase-quote";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";
import { makeEntryPackOrderPaymentHandler } from "./entry-pack-order-payment-handler";
import {
  payForEntryPack,
  repriceEntryPackPurchase,
} from "./entry-pack-purchase";
import { getPassPurchasePriceFingerprint } from "./entry-pack-quote";
import {
  canConfirmUnlimitedPass,
  settlePassPurchase,
} from "./entry-pack-settlement";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";
import { recordUnlimitedRenewalAgreement } from "./unlimited-auto-renewal-ledger";
import {
  confirmUnlimitedPassDays,
  createUnlimitedPassHolds,
  readUnlimitedPassDays,
  reconfirmUnlimitedPassHolds,
  releaseUnlimitedPassDays,
} from "./unlimited-pass-holds";
import { recordUnlimitedPassOrder } from "./unlimited-pass-orders";

let database: WorkspacePostgresSuiteDatabase | null;
beforeAll(async () => {
  database = await createWorkspacePostgresSuiteDatabase(
    "unlimited_payment_recovery"
  );
});
afterAll(async () => {
  await database?.close();
});

const it = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);
const renewalPreviewEnabled = mock(() => false);
mock.module("./cowork-unlimited-auto-renewal-release-gate", () => ({
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun:
    CoworkUnlimitedAutoRenewalReleaseGate.fromEvaluation(
      Effect.sync(() => renewalPreviewEnabled())
    ),
}));
const { loadUnlimitedCheckoutContinuation } = await import(
  "./unlimited-pass-purchase"
);
const customerId = DotyposCustomerIdSchema.make("123");
const tableId = DotyposTableIdSchema.make("42");
const table = Schema.decodeUnknownSync(DotyposTableSchema)({
  id: tableId,
  _cloudId: "1",
  display: true,
  enabled: true,
  name: "Synthetic reserved desk",
  seats: "1",
  tags: ["cowork:reserved-desk"],
});
const provider = makeInMemoryDotypos({ tables: [table] });
const date = (day: Temporal.PlainDate) =>
  plainDateStringSchema.make(day.toString());
const price = currencyCZK(599_000);

const recordPurchase = (
  now: Temporal.Instant,
  startDaysAhead = 10,
  tier: "reserved-desk" | "open-space" = "reserved-desk",
  autoRenew?: true,
  previous?: Pick<
    typeof passPurchases.$inferSelect,
    "id" | "buyerAccountId" | "validUntil"
  >,
  buyerCustomerId = customerId
) =>
  Effect.gen(function* () {
    const { db, transaction } = yield* WorkspaceDatabase;
    const accountId =
      previous?.buyerAccountId ??
      customerAccountIdSchema.make(crypto.randomUUID());
    if (!previous) yield* db.insert(customerAccounts).values({ id: accountId });
    const start = previous
      ? Temporal.PlainDate.from(previous.validUntil)
      : getCurrentWorkspaceDate(now).add({ days: startDaysAhead });
    return yield* transaction(
      recordUnlimitedPassOrder({
        orderId: orderIdSchema.make(crypto.randomUUID()),
        locale: "en-US",
        ...(autoRenew && { autoRenew }),
        ...(previous && { renewsPassId: previous.id }),
        buyer: { accountId, customerId: buyerCustomerId },
        holder: { accountId, customerId: buyerCustomerId },
        createdAt: now,
        selection:
          tier === "open-space"
            ? { startDate: date(start), tier, coffee: false }
            : { startDate: date(start), tier },
        quote: {
          product: { kind: "unlimited", tier },
          discountableSubtotal: price,
          discountedSubtotal: price,
          totalDiscount: currencyCZK(0),
          discounts: [],
        },
        days: Array.from({ length: unlimitedPassDays }, (_, offset) => ({
          serviceDate: date(start.add({ days: offset })),
          tableId,
        })),
      })
    );
  });

const readState = (orderId: typeof orders.$inferSelect.id) =>
  Effect.gen(function* () {
    const { db } = yield* WorkspaceDatabase;
    const [order] = yield* db
      .select()
      .from(orders)
      .where(eq(orders.id, orderId));
    const [purchase] = yield* db
      .select()
      .from(passPurchases)
      .where(eq(passPurchases.id, orderId));
    const attempts = yield* db
      .select()
      .from(paymentAttempts)
      .where(eq(paymentAttempts.orderId, orderId));
    return { order, purchase, attempts };
  });

const recordAttempt = (
  orderId: typeof orders.$inferSelect.id,
  state: "expired" | "paid",
  now: Temporal.Instant
) =>
  Effect.gen(function* () {
    const { db } = yield* WorkspaceDatabase;
    const id = paymentAttemptIdSchema.make(crypto.randomUUID());
    yield* db.insert(paymentAttempts).values({
      id,
      orderId,
      provider: "nexi",
      providerOrderId: id,
      state,
      failureCode: state === "expired" ? "fixture_expired" : null,
      amountValue: price.value,
      amountExponent: 2,
      currency: "CZK",
      updatedAt: now,
    });
    return id;
  });

const servicesFor = (
  dotypos: typeof DotyposService.Service,
  analytics: ICheckoutAnalytics = silentCheckoutAnalytics
) => {
  const db = requireTestDatabase(database);
  return Layer.mergeAll(
    db.layer,
    WorkspaceDatabaseAdvisoryLock.makeLayer(db.databasePool),
    Layer.succeed(DotyposService, dotypos),
    WorkspaceReservationRepository.Default.pipe(Layer.provide(db.layer)),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
      listLimitations: () => Effect.succeed([]),
    }),
    Layer.mock(CustomerAccountSections, {}),
    Layer.mock(EmailConfigTag, {}),
    Layer.mock(EmailServiceTag, {}),
    Layer.succeed(CheckoutAnalytics, analytics),
    Layer.mock(AccountingDocumentSnapshots, {
      findPassPurchase: () => Effect.undefined,
      recordPassPurchase: () => Effect.void,
    }),
    Layer.mock(InvoiceRepository, { issueEntryPack: () => Effect.undefined }),
    Layer.mock(InvoiceEmailDeliveryService, {}),
    Layer.mock(InvoiceEmailDeliveryRepository, {}),
    Layer.mock(PaymentProviders, { activeProviders: ["nexi"] }),
    Layer.mock(PaymentRefundService, {
      reconcileAttempt: () => Effect.succeed("no_refund"),
    }),
    Layer.mock(ProviderPaymentFinalizationService, {})
  );
};

const withInterruptedHoldRead = (service: typeof DotyposService.Service) => {
  let interruptRead = true;
  return {
    ...service,
    getReservationsByIds: (ids, options) =>
      Effect.suspend(() => {
        if (!interruptRead) return service.getReservationsByIds(ids, options);
        interruptRead = false;
        return Effect.fail(
          new DotyposRejected({
            operation: "getReservationsByIds",
            reason: "invalid-response",
          })
        );
      }),
  } satisfies typeof DotyposService.Service;
};

for (const { boundary, daysAhead } of [
  { boundary: "a failed provider read", daysAhead: 465 },
  { boundary: "payment with a stale price", daysAhead: 505 },
  { boundary: "repricing discounts", daysAhead: 545 },
  { boundary: "payment discount affirmation", daysAhead: 585 },
] as const) {
  it(`returns quote-expired at checkout when the first day closes at ${boundary}`, async () => {
    const start = getCurrentWorkspaceDate().add({ days: daysAhead });
    const closesAt = Temporal.Instant.from(
      getCoworkReservationInterval("reserved-desk", start.toString()).endsAt
    );
    const beforeClosing = closesAt.subtract({ minutes: 2 });
    const closeFirstDay = TestClock.setTime(closesAt.epochMilliseconds);
    const services = servicesFor({
      ...provider.service,
      getReservationsByIds: (ids, options) =>
        boundary === "a failed provider read"
          ? closeFirstDay.pipe(
              Effect.andThen(
                Effect.fail(
                  new DotyposRejected({
                    operation: "getReservationsByIds",
                    reason: "invalid-response",
                  })
                )
              )
            )
          : provider.service.getReservationsByIds(ids, options),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(beforeClosing.epochMilliseconds);
        const purchase = yield* recordPurchase(beforeClosing, 0);
        yield* createUnlimitedPassHolds(purchase);
        const handler = yield* makeEntryPackOrderPaymentHandler;
        const session = {
          accountId: purchase.buyerAccountId,
          email: testEmailAddress("cutoff-buyer"),
          deletionRequested: false,
          ...testSessionProfile,
        };
        const storedQuote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
          purchase.quote
        );
        const quote = {
          ...storedQuote,
          discountableSubtotal: currencyCZK(100_000),
          discountedSubtotal: currencyCZK(100_000),
        };
        const stale = boundary === "payment with a stale price";
        const input = {
          orderId: purchase.id,
          productKind: "unlimited",
          displayedPriceFingerprint: getPassPurchasePriceFingerprint(
            stale ? quote : storedQuote
          ),
        } as const;
        if (stale) yield* closeFirstDay;
        const checkout =
          boundary === "repricing discounts"
            ? repriceEntryPackPurchase(input)
            : payForEntryPack({
                ...input,
                accepted: true,
                acceptedDocuments: [],
              });
        const outcome = yield* checkout.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(CurrentCustomerAccount, {
                requireActive: Effect.succeed(session),
              }),
              Layer.mock(CustomerAccountSections, {
                withActiveAccount: (_id, work) =>
                  Effect.provideService(work, HeldCustomerAccount, session),
              }),
              passCheckoutTestServices(Effect.succeed(true)),
              Layer.succeed(
                OrderPaymentHandlers,
                OrderPaymentHandlers.make({ "pass-purchase": handler }, () =>
                  Effect.succeed("pass-purchase")
                )
              ),
              Layer.mock(DiscountService, {
                quote: () => closeFirstDay.pipe(Effect.as(quote)),
                affirmDisplayedDiscounts: () =>
                  closeFirstDay.pipe(
                    Effect.as({
                      quote,
                      commitment: makeDiscountCommitment({
                        product: { kind: "unlimited", tier: purchase.tier },
                        firstServiceDate: purchase.validFrom,
                        applications: [],
                      }),
                    })
                  ),
              }),
              Layer.mock(CustomerAccountContactService, {}),
              Layer.mock(CheckoutAnalytics, {}),
              Layer.mock(LatePaymentVerificationService, {}),
              Layer.mock(LegalEvidenceEventRepository, {})
            )
          ),
          Effect.result
        );
        expect(outcome).toMatchObject({
          failure: { _tag: "EntryPackPurchaseError", reason: "quote-expired" },
        });
        const state = yield* readState(purchase.id);
        expect(state.purchase?.quote).toEqual(purchase.quote);
        expect(state.order?.activePaymentAttemptId).toBeNull();
        expect(state.attempts).toHaveLength(0);
      }).pipe(Effect.provide(Layer.merge(services, TestClock.layer())))
    );
  });
}

for (const { tier, closesDuring, daysAhead } of [
  { tier: "open-space", closesDuring: "provider read", daysAhead: 345 },
  { tier: "reserved-desk", closesDuring: "admission", daysAhead: 385 },
] as const) {
  it(`refuses a new ${tier} payment when the first day closes during ${closesDuring}`, async () => {
    const start = getCurrentWorkspaceDate().add({ days: daysAhead });
    const closesAt = Temporal.Instant.from(
      getCoworkReservationInterval(tier, start.toString()).endsAt
    );
    const beforeClosing = closesAt.subtract({ minutes: 2 });
    const closeFirstDay = TestClock.setTime(closesAt.epochMilliseconds);
    let providerReads = 0;
    let consentWrites = 0;
    const services = servicesFor({
      ...provider.service,
      getReservationsByIds: (ids, options) =>
        provider.service.getReservationsByIds(ids, options).pipe(
          Effect.tap(() => {
            providerReads++;
            return closesDuring === "provider read"
              ? closeFirstDay
              : Effect.void;
          })
        ),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(beforeClosing.epochMilliseconds);
        const purchase = yield* recordPurchase(beforeClosing, 0, tier);
        yield* createUnlimitedPassHolds(purchase);
        const reconfirmed = yield* Effect.result(
          reconfirmUnlimitedPassHolds(purchase)
        );
        expect(reconfirmed._tag).toBe(
          closesDuring === "provider read" ? "Failure" : "Success"
        );

        const handler = yield* makeEntryPackOrderPaymentHandler;
        const product = { kind: "unlimited", tier } as const;
        const admitted = yield* Effect.result(
          handler.admitProvider({
            orderId: purchase.id,
            amount: price,
            locale: purchase.locale,
            provider: "nexi",
            providerOrderId: `synthetic-cutoff-${tier}`,
            details: {
              approvedAfterAttemptId: null,
              recordConsent: Effect.gen(function* () {
                consentWrites++;
                yield* closeFirstDay;
              }),
              commitment: makeDiscountCommitment({
                product,
                firstServiceDate: purchase.validFrom,
                applications: [],
              }),
              snapshot: {
                orderId: purchase.id,
                dotyposCustomerId: customerId,
                locale: purchase.locale,
                supplier: workspaceAccountingSupplier,
                buyer: { kind: "person", legalName: "Synthetic Buyer" },
                billing: defaultReservationBillingSelection,
                delivery: { email: testEmailAddress("cutoff-buyer") },
                serviceDate: purchase.validFrom,
                product,
                quote: purchase.quote,
              },
            },
          })
        );
        expect(admitted).toMatchObject({
          failure: {
            operation: "PaymentLifecycleRepository.admitUnlimitedPassFirstDay",
          },
        });
        expect(consentWrites).toBe(closesDuring === "admission" ? 1 : 0);

        const alreadyClosed = yield* Effect.result(
          reconfirmUnlimitedPassHolds(purchase)
        );
        expect(alreadyClosed).toMatchObject({
          failure: { _tag: "UnlimitedPassHoldsUnavailable", reason: "changed" },
        });
        expect(providerReads).toBe(1);

        const state = yield* readState(purchase.id);
        expect(state.order).toMatchObject({
          activePaymentAttemptId: null,
          paymentState: "not_started",
        });
        expect(state.attempts).toHaveLength(0);
      }).pipe(Effect.provide(Layer.merge(services, TestClock.layer())))
    );
  });
}

const accountSectionsFor = (id: typeof customerAccountIdSchema.Type) => {
  const databaseForRenewal = requireTestDatabase(database);
  return CustomerAccountSections.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Default.pipe(
          Layer.provide(databaseForRenewal.layer)
        ),
        WorkspaceDatabaseAdvisoryLock.makeLayer(
          databaseForRenewal.databasePool
        ),
        signedInAuthentication(id)
      )
    )
  );
};

it("binds Unlimited renewal consent to the paid attempt and lets only the owner stop it", async () => {
  const now = Temporal.Instant.from("2033-02-01T12:00:00Z");
  const databaseForRenewal = requireTestDatabase(database);
  let providerSessions = 0;
  let requestedContract: string | undefined;
  let loseNextCreation = false;
  renewalPreviewEnabled.mockReturnValue(true);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(now.epochMilliseconds);
        const { db, transaction } = yield* WorkspaceDatabase;
        const purchase = yield* recordPurchase(now, 10, "reserved-desk", true);
        const accountId = purchase.buyerAccountId;
        const otherBuyer = customerAccountIdSchema.make(crypto.randomUUID());
        yield* db.insert(customerAccounts).values({ id: otherBuyer });
        const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
          purchase.quote
        );
        const fingerprint = getPassPurchasePriceFingerprint(quote);
        const renewal = yield* readUnlimitedAutoRenewalDisclosure(
          purchase
        ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
        expect(renewal).toMatchObject({
          nextRenewalOn: purchase.validUntil,
          amount: price,
        });
        if (!renewal) throw new Error("Missing renewal agreement");
        const { termsPath, ...authorization } = renewal;
        const session = yield* Effect.flatMap(
          CustomerAuthentication,
          ({ currentUser }) => currentUser
        ).pipe(Effect.provide(signedInAuthentication(accountId)));
        if (!session) throw new Error("Missing synthetic session");
        yield* db.insert(authUser).values([
          {
            id: accountId,
            email: session.email,
            name: "Synthetic Unlimited Buyer",
            emailVerified: true,
          },
          {
            id: otherBuyer,
            email: testEmailAddress("other-unlimited-buyer"),
            name: "Synthetic Other Buyer",
            emailVerified: true,
          },
        ]);
        let snapshot:
          | Parameters<
              typeof AccountingDocumentSnapshots.Service.recordPassPurchase
            >[0]["snapshot"]
          | null = null;
        const snapshots = Layer.mock(AccountingDocumentSnapshots, {
          findPassPurchase: () => Effect.sync(() => snapshot),
          recordPassPurchase: (input) =>
            Effect.sync(() => {
              snapshot = input.snapshot;
            }),
        });
        const delivered: EmailMessage[] = [];
        const handler = yield* makeEntryPackOrderPaymentHandler.pipe(
          Effect.provide(
            Layer.mergeAll(
              snapshots,
              Layer.mock(EmailConfigTag, {
                defaultFrom: { email: testEmailAddress("pass-sender") },
              }),
              Layer.mock(EmailServiceTag, {
                send: (message) =>
                  Effect.sync(() => {
                    delivered.push(message);
                    return {
                      id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
                      status: "sent" as const,
                      provider: "fixture",
                      timestamp: new Date(now.epochMilliseconds),
                    };
                  }),
              })
            )
          )
        );
        const checkoutServices = Layer.mergeAll(
          snapshots,
          Layer.mock(CurrentCustomerAccount, {
            requireActive: Effect.succeed(session),
          }),
          passCheckoutTestServices(Effect.succeed(true)),
          Layer.succeed(
            OrderPaymentHandlers,
            OrderPaymentHandlers.make({ "pass-purchase": handler }, () =>
              Effect.succeed("pass-purchase")
            )
          ),
          Layer.mock(DiscountService, {
            affirmDisplayedDiscounts: () =>
              Effect.succeed({
                quote,
                commitment: makeDiscountCommitment({
                  product: { kind: "unlimited", tier: purchase.tier },
                  firstServiceDate: purchase.validFrom,
                  applications: [],
                }),
              }),
          }),
          Layer.mock(CustomerAccountContactService, {
            linkedContact: () =>
              Effect.succeed({
                accountId,
                dotyposCustomerId: customerId,
                email: session.email,
                name: "Synthetic Unlimited Buyer",
                phone: null,
              }),
          }),
          Layer.mock(CheckoutAnalytics, { paymentStarted: () => Effect.void }),
          Layer.mock(LatePaymentVerificationService, {}),
          LegalEvidenceEventRepository.Default.pipe(
            Layer.provide(databaseForRenewal.layer)
          ),
          PaymentProvidersFromNexi.pipe(
            Layer.provide(
              Layer.mock(NexiService, {
                createHostedPaymentPage: ({
                  orderId,
                  scheduledContractEnrollment,
                }) =>
                  Effect.gen(function* () {
                    expect(scheduledContractEnrollment).toMatchObject({
                      purpose: "initial",
                      customerReference:
                        getSavedCardCustomerReference(accountId),
                      contractFrequencyDays: 30,
                    });
                    requestedContract = scheduledContractEnrollment?.contractId;
                    providerSessions += 1;
                    if (loseNextCreation) {
                      loseNextCreation = false;
                      return yield* new NetworkError({
                        message: "synthetic lost creation",
                      });
                    }
                    return {
                      orderId,
                      hostedPage: "https://nexi.test/payment",
                      securityToken: "synthetic-session",
                    };
                  }),
                getOrder: () =>
                  Effect.fail(
                    new ExternalAPIError({
                      service: "Nexi",
                      operation: "Get order",
                      statusCode: 404,
                    })
                  ),
              })
            )
          )
        );
        const shown = yield* loadUnlimitedCheckoutContinuation(
          purchase.id,
          "payment"
        ).pipe(Effect.provide(checkoutServices));
        if (shown?.kind !== "pay") throw new Error("Expected the Pay page");
        expect(shown.payment.disclosure).toMatchObject({ renewal });
        const pay = (
          renewalAuthorization: typeof authorization | undefined,
          displayedPriceFingerprint = fingerprint,
          billing: ReservationBillingSelection = defaultReservationBillingSelection
        ) =>
          payForEntryPack({
            orderId: purchase.id,
            productKind: "unlimited",
            accepted: true,
            billing,
            acceptedDocuments: shown.payment.disclosure.documents,
            displayedPriceFingerprint,
            ...(renewalAuthorization && { renewalAuthorization }),
          }).pipe(
            Effect.provide(
              Layer.merge(checkoutServices, accountSectionsFor(accountId))
            )
          );

        for (const invalid of [
          undefined,
          { ...authorization, amount: currencyCZK(1) },
          { ...authorization, termsHash: "0".repeat(64) },
          { ...authorization, nextRenewalOn: purchase.validFrom },
        ]) {
          expect(yield* Effect.result(pay(invalid))).toMatchObject({
            failure: { reason: "terms-changed", renewal },
          });
        }
        expect(yield* pay(authorization, "0".repeat(64))).toMatchObject({
          status: "pricing_changed",
        });
        yield* createUnlimitedPassHolds(purchase);
        expect(yield* Effect.result(pay(authorization))).toMatchObject({
          failure: {
            reason: "terms-changed",
            earlyStartRequired: true,
            renewal,
          },
        });
        expect((yield* readState(purchase.id)).attempts).toHaveLength(0);
        expect(providerSessions).toBe(0);

        // Keep evidence from an expired attempt so cancellation must select the paid attempt.
        const expiredAt = now.subtract({ minutes: 1 });
        const expiredId = yield* recordAttempt(
          purchase.id,
          "expired",
          expiredAt
        );
        yield* transaction(
          recordUnlimitedRenewalAgreement({
            accountId,
            paymentAttemptId: expiredId,
            disclosure: renewal,
            quoteFingerprint: fingerprint,
            acceptedAt: expiredAt,
            providerContractId: NexiContractIdSchema.make("urexpired"),
          })
        );
        const payAsCompany = pay(authorization, fingerprint, {
          purpose: "business",
          invoice: "required",
          buyer: {
            kind: "business",
            legalName: "Synthetic Unlimited Company",
            companyId: "12345679",
            address: {
              line1: "Fixture Street 1",
              city: "Praha",
              postalCode: "18000",
              country: "CZ",
            },
          },
        });
        loseNextCreation = true;
        expect(yield* Effect.result(payAsCompany)).toMatchObject({
          failure: { _tag: "PaymentProviderError" },
        });
        const authorizedContract = requestedContract;
        // The database stamps rows with the real time, not the test's.
        yield* db
          .update(paymentAttempts)
          .set({ createdAt: now })
          .where(
            and(
              eq(paymentAttempts.orderId, purchase.id),
              eq(paymentAttempts.state, "created")
            )
          );
        // Paying again creates the missing page of the same attempt, with the
        // renewal contract its authorization names.
        expect(yield* payAsCompany).toMatchObject({ status: "hosted" });
        expect(requestedContract).toBe(authorizedContract);
        expect(providerSessions).toBe(2);
        const { order, attempts } = yield* readState(purchase.id);
        const attempt = attempts.find(
          ({ id }) => id === order?.activePaymentAttemptId
        );
        if (!attempt) throw new Error("Missing payment attempt");
        const evidence = db
          .select()
          .from(unlimitedRenewalAgreements)
          .where(eq(unlimitedRenewalAgreements.acceptedAttemptId, attempt.id));
        expect((yield* evidence)[0]).toMatchObject({
          amountValue: price.value,
          nextRenewalOn: purchase.validUntil,
          termsHash: authorization.termsHash,
          termsPath,
          quoteFingerprint: fingerprint,
          endedAt: null,
        });
        expect((yield* listUnlimitedAutoRenewals(accountId)).size).toBe(0);

        yield* handler.markPaid({
          orderId: purchase.id,
          id: attempt.id,
          paidAt: now,
        });
        expect((yield* listUnlimitedAutoRenewals(accountId)).size).toBe(0);
        yield* confirmUnlimitedPassDays(purchase);
        expect(
          (yield* settlePassPurchase(purchase.id, attempt.id))?.status
        ).toBe("active");
        expect(
          (yield* listUnlimitedAutoRenewals(accountId)).get(purchase.id)
        ).toEqual({
          termsPath: "/en-US/terms-and-conditions#section-16",
          status: "pending",
          canChangeCard: true,
          nextRenewalOn: purchase.validUntil,
          amount: price,
        });
        expect((yield* listUnlimitedAutoRenewals(otherBuyer)).size).toBe(0);
        expect(
          yield* stopUnlimitedAutoRenewal(otherBuyer, purchase.id).pipe(
            Effect.provide(accountSectionsFor(otherBuyer))
          )
        ).toEqual({ status: "unavailable" });

        yield* handler.fulfill(purchase.id);
        expect(delivered).toHaveLength(1);
        const receipt = delivered[0];
        expect(receipt?.text).toContain(
          "authorized automatic card payments every 30 days"
        );
        expect(receipt?.text).toContain("Stop renewal before");
        expect(receipt?.text).toContain("5,990");
        expect(receipt?.text).toContain("6,073.19");
        expect(receipt?.html).toContain("/account/passes");
        expect(receipt?.attachments?.[0]?.content.toString()).toContain(
          "16.8 If a renewal payment fails"
        );
        const cards = yield* Effect.provide(
          Effect.service(SavedCardContractRepository),
          SavedCardContractRepository.Default
        );
        const initial = yield* cards.renewalContract(accountId, purchase.id);
        expect(initial).toBeDefined();
        expect(initial).toBe(requestedContract);
        expect(
          yield* cards.renewalContract(otherBuyer, purchase.id)
        ).toBeUndefined();
        if (!initial) throw new Error("Missing scheduled mandate");
        const replace = Effect.fnUntraced(function* (
          suffix: string,
          prior = initial
        ) {
          const orderId = NexiOrderIdSchema.make(`dhswap${suffix}`);
          yield* cards.createEnrollment({
            orderId,
            customerAccountId: accountId,
            providerCustomerId: getSavedCardCustomerReference(accountId),
            providerContractId: NexiContractIdSchema.make(`ur${suffix}`),
            replacement: { contractId: prior, orderId: purchase.id },
            securityTokenDigest: "a".repeat(64),
          });
          const enrollment = yield* cards.findEnrollmentByOrderId(orderId);
          if (!enrollment) throw new Error("Missing enrollment");
          return enrollment;
        });
        const stale = yield* replace("stale");
        const latest = yield* replace("latest");
        expect(yield* cards.activateReplacement(stale)).toBeUndefined();
        expect(yield* cards.renewalContract(accountId, purchase.id)).toBe(
          initial
        );
        expect(yield* cards.activateReplacement(latest)).toBe(initial);
        expect(yield* cards.activateReplacement(latest)).toBeUndefined();
        expect((yield* evidence)[0]).toMatchObject({
          providerContractId: latest.providerContractId,
          amountValue: price.value,
          nextRenewalOn: purchase.validUntil,
          endedAt: null,
        });
        const cutoff = Temporal.PlainDate.from(
          purchase.validUntil
        ).toZonedDateTime("Europe/Prague");
        yield* TestClock.setTime(cutoff.epochMilliseconds - 1000);
        const late = yield* replace("late", latest.providerContractId);
        yield* TestClock.setTime(cutoff.epochMilliseconds);
        expect(yield* cards.activateReplacement(late)).toBeUndefined();
        expect((yield* evidence)[0]).toMatchObject({
          providerContractId: latest.providerContractId,
          endedAt: null,
        });
        yield* TestClock.setTime(now.epochMilliseconds);
        const inFlight = yield* replace("afterstop", latest.providerContractId);
        const stop = stopUnlimitedAutoRenewal(accountId, purchase.id).pipe(
          Effect.provide(accountSectionsFor(accountId))
        );
        expect(yield* stop).toMatchObject({ status: "cancelled" });
        expect(yield* cards.activateReplacement(inFlight)).toBeUndefined();
        const [cancelled] = yield* evidence;
        expect(cancelled?.providerContractId).toBe(latest.providerContractId);
        expect(cancelled).toMatchObject({ endReason: "customer" });
        expect(cancelled?.endedAt).not.toBeNull();
        expect(yield* stop).toEqual({ status: "already-cancelled" });
        expect((yield* evidence)[0]?.endedAt).toEqual(cancelled?.endedAt);
        const [expiredEvidence] = yield* db
          .select({
            endedAt: unlimitedRenewalAgreements.endedAt,
            currentPassId: unlimitedRenewalAgreements.currentPassId,
          })
          .from(unlimitedRenewalAgreements)
          .where(eq(unlimitedRenewalAgreements.acceptedAttemptId, expiredId));
        expect(expiredEvidence).toEqual({ endedAt: null, currentPassId: null });
        expect(
          (yield* listUnlimitedAutoRenewals(accountId)).get(purchase.id)?.status
        ).toBe("cancelled");
        expect((yield* readState(purchase.id)).purchase).toMatchObject({
          status: "active",
          validUntil: purchase.validUntil,
          accessEndsOn: null,
        });
        expect(
          (yield* readUnlimitedPassDays(purchase.id)).every(
            ({ reservationState }) => reservationState === "confirmed"
          )
        ).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.merge(servicesFor(provider.service), TestClock.layer())
        )
      )
    );
  } finally {
    renewalPreviewEnabled.mockReturnValue(false);
  }
});

it.each([
  ["paid", "2031-01-08T12:00:00Z", false],
  ["partially refunded", "2031-05-08T12:00:00Z", true],
] as const)(
  "checks a %s renewal intent when a prepaid successor activates",
  async (_label, currentTime, refunded) => {
    const now = Temporal.Instant.from(currentTime);
    renewalPreviewEnabled.mockReturnValue(true);
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(now.epochMilliseconds);
          const { db, transaction } = yield* WorkspaceDatabase;
          const source = yield* recordPurchase(now, 5, "reserved-desk", true);
          yield* db.insert(authUser).values({
            id: source.buyerAccountId,
            email: testEmailAddress(
              refunded
                ? "manual-renewal-refunded-buyer"
                : "manual-renewal-buyer"
            ),
            name: "Synthetic Renewal Buyer",
            emailVerified: true,
          });
          const paid = (purchase: typeof source) =>
            Effect.gen(function* () {
              const disclosure = yield* readUnlimitedAutoRenewalDisclosure(
                purchase
              ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
              if (!disclosure) throw new Error("Missing renewal disclosure");
              const attemptId = yield* recordAttempt(purchase.id, "paid", now);
              const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
                purchase.quote
              );
              yield* transaction(
                recordUnlimitedRenewalAgreement({
                  accountId: purchase.buyerAccountId,
                  paymentAttemptId: attemptId,
                  disclosure,
                  quoteFingerprint: getPassPurchasePriceFingerprint(quote),
                  acceptedAt: now,
                  providerContractId: NexiContractIdSchema.make(
                    `ur${attemptId.slice(0, 8)}`
                  ),
                })
              );
              yield* db
                .update(orders)
                .set({
                  paymentState: "paid",
                  activePaymentAttemptId: attemptId,
                  paidAt: now,
                })
                .where(eq(orders.id, purchase.id));
              yield* settlePassPurchase(purchase.id);
              return attemptId;
            });

          yield* createUnlimitedPassHolds(source);
          const firstAttempt = yield* paid(source);
          yield* confirmUnlimitedPassDays(source);
          expect(
            (yield* settlePassPurchase(source.id, firstAttempt))?.status
          ).toBe("active");
          const currentPlans = listUnlimitedAutoRenewals(source.buyerAccountId);
          expect((yield* currentPlans).get(source.id)?.status).toBe("pending");
          if (refunded) {
            yield* db
              .update(paymentAttempts)
              .set({
                refundState: "refunded",
                refundedAmountValue: price.value / 2,
                refundedAt: now,
              })
              .where(eq(paymentAttempts.id, firstAttempt));
          }
          const previousStatus = refunded ? undefined : "pending";

          const successor = yield* recordPurchase(
            now,
            0,
            "reserved-desk",
            true,
            source
          );
          expect(successor).toMatchObject({
            autoRenew: true,
            renewsPassId: source.id,
            validFrom: source.validUntil,
          });
          yield* createUnlimitedPassHolds(successor);
          expect((yield* currentPlans).get(source.id)?.status).toBe(
            previousStatus
          );
          const secondAttempt = yield* paid(successor);
          expect((yield* currentPlans).get(source.id)?.status).toBe(
            previousStatus
          );
          expect((yield* currentPlans).has(successor.id)).toBe(false);

          yield* confirmUnlimitedPassDays(successor);
          const settle = settlePassPurchase(successor.id, secondAttempt);
          if (refunded) {
            expect((yield* settle)?.status).toBe("active");
          } else {
            const replacing = yield* Deferred.make<void>();
            const send = mock<typeof EmailServiceTag.Service.send>(() =>
              Effect.fail(
                new EmailServiceError("Unexpected cancellation email")
              )
            );
            const cancellation = yield* Deferred.await(replacing).pipe(
              Effect.andThen(cancelSessionUnlimitedAutoRenewal(source.id)),
              Effect.provide(
                Layer.mergeAll(
                  accountSectionsFor(source.buyerAccountId),
                  signedInAuthentication(source.buyerAccountId),
                  Layer.mock(EmailConfigTag, {
                    defaultFrom: { email: testEmailAddress("pass-sender") },
                  }),
                  Layer.mock(EmailServiceTag, { send })
                )
              ),
              Effect.forkChild
            );
            // Keep the successor uncommitted until the stale cancellation has
            // read the old intent and is blocked on the same authorization.
            const activated = yield* transaction(
              settle.pipe(
                Effect.tap(() => Deferred.succeed(replacing, undefined)),
                Effect.tap(() =>
                  Effect.promise(() =>
                    waitForPostgresLockWaiter(
                      requireTestDatabase(database).pool,
                      {
                        condition: `locktype = 'transactionid' and pid in (
                    select pid from pg_stat_activity where datname = current_database()
                    and query ilike 'select%unlimited_renewal_agreements%'
                  )`,
                        description:
                          "cancellation waiting for successor settlement",
                      }
                    )
                  )
                )
              )
            );
            expect(activated?.status).toBe("active");
            expect(yield* Fiber.join(cancellation)).toBe("unavailable");
            expect(send).not.toHaveBeenCalled();
          }
          expect(
            yield* settlePassPurchase(successor.id, secondAttempt)
          ).toBeUndefined();
          // A stale dialog for the old pass must not confirm that the successor stopped.
          expect(
            yield* stopUnlimitedAutoRenewal(
              source.buyerAccountId,
              source.id
            ).pipe(Effect.provide(accountSectionsFor(source.buyerAccountId)))
          ).toEqual({ status: "unavailable" });
          const plans = yield* currentPlans;
          expect(plans.get(source.id)?.status).toBe(
            refunded ? undefined : "cancelled"
          );
          expect(plans.get(successor.id)).toEqual({
            termsPath: "/en-US/terms-and-conditions#section-16",
            status: "pending",
            canChangeCard: true,
            nextRenewalOn: successor.validUntil,
            amount: price,
          });
          const [stopped] = yield* db
            .select()
            .from(unlimitedRenewalAgreements)
            .where(
              eq(unlimitedRenewalAgreements.acceptedAttemptId, firstAttempt)
            );
          expect(stopped).toMatchObject({ endReason: "replaced" });
        }).pipe(
          Effect.provide(
            Layer.merge(servicesFor(provider.service), TestClock.layer())
          )
        )
      );
    } finally {
      renewalPreviewEnabled.mockReturnValue(false);
    }
  }
);

it("suppresses a subscriber's earlier auto-renewal when they receive a gifted Unlimited pass covering their renewal date without affecting the buyer's renewal", async () => {
  const now = Temporal.Instant.from("2028-05-01T08:00:00Z");
  renewalPreviewEnabled.mockReturnValue(true);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(now.epochMilliseconds);
        const { db, transaction } = yield* WorkspaceDatabase;
        const recipientPass = yield* recordPurchase(
          now,
          5,
          "reserved-desk",
          true
        );
        const buyerPass = yield* recordPurchase(now, 5, "open-space", true);

        const activateAutoRenewPass = (purchase: typeof recipientPass) =>
          Effect.gen(function* () {
            const disclosure = yield* readUnlimitedAutoRenewalDisclosure(
              purchase
            ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
            if (!disclosure) throw new Error("Missing renewal disclosure");
            yield* createUnlimitedPassHolds(purchase);
            const attemptId = yield* recordAttempt(purchase.id, "paid", now);
            const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
              purchase.quote
            );
            yield* transaction(
              recordUnlimitedRenewalAgreement({
                accountId: purchase.buyerAccountId,
                paymentAttemptId: attemptId,
                disclosure,
                quoteFingerprint: getPassPurchasePriceFingerprint(quote),
                acceptedAt: now,
                providerContractId: NexiContractIdSchema.make(
                  `ur${attemptId.slice(0, 8)}`
                ),
              })
            );
            yield* db
              .update(orders)
              .set({
                paymentState: "paid",
                activePaymentAttemptId: attemptId,
                paidAt: now,
              })
              .where(eq(orders.id, purchase.id));
            yield* settlePassPurchase(purchase.id);
            yield* confirmUnlimitedPassDays(purchase);
            expect(
              (yield* settlePassPurchase(purchase.id, attemptId))?.status
            ).toBe("active");
            return attemptId;
          });

        const recipientAttempt = yield* activateAutoRenewPass(recipientPass);
        const buyerAttempt = yield* activateAutoRenewPass(buyerPass);

        expect(
          (yield* listUnlimitedAutoRenewals(recipientPass.holderAccountId)).get(
            recipientPass.id
          )?.status
        ).toBe("pending");
        expect(
          (yield* listUnlimitedAutoRenewals(buyerPass.holderAccountId)).get(
            buyerPass.id
          )?.status
        ).toBe("pending");

        const giftStart = Temporal.PlainDate.from(recipientPass.validUntil);
        const gift = yield* transaction(
          recordUnlimitedPassOrder({
            orderId: orderIdSchema.make(crypto.randomUUID()),
            buyer: { accountId: buyerPass.buyerAccountId, customerId },
            holder: { accountId: recipientPass.holderAccountId, customerId },
            locale: "en-US",
            createdAt: now,
            selection: {
              tier: "open-space",
              startDate: date(giftStart),
              coffee: false,
            },
            quote: {
              product: { kind: "unlimited", tier: "open-space" },
              discountableSubtotal: price,
              discounts: [],
              totalDiscount: currencyCZK(0),
              discountedSubtotal: price,
            },
            days: Array.from({ length: unlimitedPassDays }, (_, offset) => ({
              serviceDate: date(giftStart.add({ days: offset })),
              tableId,
            })),
          })
        );
        yield* createUnlimitedPassHolds(gift);
        const giftAttempt = yield* recordAttempt(gift.id, "paid", now);
        yield* db
          .update(orders)
          .set({
            paymentState: "paid",
            activePaymentAttemptId: giftAttempt,
            paidAt: now,
          })
          .where(eq(orders.id, gift.id));
        yield* settlePassPurchase(gift.id);
        yield* confirmUnlimitedPassDays(gift);
        expect((yield* settlePassPurchase(gift.id, giftAttempt))?.status).toBe(
          "active"
        );

        expect(
          (yield* listUnlimitedAutoRenewals(recipientPass.holderAccountId)).get(
            recipientPass.id
          )?.status
        ).toBe("cancelled");
        const [recipientAuth] = yield* db
          .select()
          .from(unlimitedRenewalAgreements)
          .where(
            eq(unlimitedRenewalAgreements.acceptedAttemptId, recipientAttempt)
          );
        expect(recipientAuth).toMatchObject({
          endReason: "replaced",
        });

        expect(
          (yield* listUnlimitedAutoRenewals(buyerPass.holderAccountId)).get(
            buyerPass.id
          )?.status
        ).toBe("pending");
        const [buyerAuth] = yield* db
          .select()
          .from(unlimitedRenewalAgreements)
          .where(
            eq(unlimitedRenewalAgreements.acceptedAttemptId, buyerAttempt)
          );
        expect(buyerAuth).toMatchObject({
          endedAt: null,
        });
      }).pipe(
        Effect.provide(
          Layer.merge(servicesFor(provider.service), TestClock.layer())
        )
      )
    );
  } finally {
    renewalPreviewEnabled.mockReturnValue(false);
  }
});

it.each([
  { refundedAmountValue: null, daysAhead: 10, recovery: "grants the pass" },
  {
    refundedAmountValue: 100_000,
    daysAhead: 705,
    recovery: "requires the rest back",
  },
])(
  "after an interrupted read of replacement holds, a verified capture with $refundedAmountValue refunded $recovery",
  async ({ refundedAmountValue, daysAhead }) => {
    const now = Temporal.Now.instant().round({ smallestUnit: "millisecond" });
    const purchase = await Effect.runPromise(
      recordPurchase(now, daysAhead).pipe(
        Effect.provide(requireTestDatabase(database).layer)
      )
    );
    const paymentCompleted = mock(() => Effect.void);
    const services = servicesFor(
      withInterruptedHoldRead({
        ...provider.service,
        getTables: () =>
          Effect.gen(function* () {
            const { attempts, order } = yield* readState(purchase.id).pipe(
              Effect.provide(requireTestDatabase(database).layer)
            );
            expect(attempts[0]).toMatchObject({
              state: "paid",
              refundState: "not_required",
              lastProviderOperationId: "verified-operation",
            });
            expect(order?.paidAt?.toString()).toBe(now.toString());
            return yield* provider.service.getTables();
          }),
      }),
      { ...silentCheckoutAnalytics, paymentCompleted }
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* WorkspaceDatabase;
        const attemptId = yield* recordAttempt(purchase.id, "expired", now);
        yield* db
          .update(orders)
          .set({ paymentState: "expired", activePaymentAttemptId: attemptId })
          .where(eq(orders.id, purchase.id));
        yield* settlePassPurchase(purchase.id);
        const handler = yield* makeEntryPackOrderPaymentHandler;
        const interrupted = yield* Effect.result(
          handler.startRecovery({
            orderId: purchase.id,
            paymentAttemptId: attemptId,
            providerOperationId: "verified-operation",
            providerStatus: "EXECUTED",
            verifiedPaidAt: now,
          })
        );
        expect(interrupted).toMatchObject({
          failure: {
            _tag: "DotyposRejected",
            operation: "getReservationsByIds",
          },
        });
        expect(paymentCompleted).not.toHaveBeenCalled();
        const recorded = yield* readState(purchase.id);
        expect(recorded.order?.paymentState).toBe("expired");
        expect(recorded.purchase?.status).toBe("pending_payment");
        const replacementDays = yield* readUnlimitedPassDays(purchase.id);
        expect(
          replacementDays.every(
            ({ reservationState }) => reservationState === "held"
          )
        ).toBe(true);
        expect(yield* reconcileUnlimitedPassReleases({ now, limit: 2 })).toBe(
          0
        );

        const refundAt = now.add({ minutes: 1 });
        if (refundedAmountValue !== null) {
          yield* db
            .update(paymentAttempts)
            .set({
              refundState: "refunded",
              refundedAmountValue,
              refundedAt: refundAt,
              updatedAt: refundAt,
            })
            .where(eq(paymentAttempts.id, attemptId));
        }

        const registry = OrderPaymentHandlers.make(
          { "pass-purchase": handler },
          () => Effect.succeed("pass-purchase")
        );
        expect(
          yield* reconcilePassPurchases({
            now: now.add({ minutes: 6 }),
            limit: 1,
          }).pipe(Effect.provideService(OrderPaymentHandlers, registry))
        ).toMatchObject({ recoveriesRetried: 1 });
        const recovered = yield* readState(purchase.id);
        if (refundedAmountValue !== null) {
          expect(paymentCompleted).not.toHaveBeenCalled();
          expect(recovered.order?.paymentState).toBe("expired");
          expect(recovered.purchase?.status).toBe("void");
          expect(recovered.attempts[0]).toMatchObject({
            refundState: "required",
            refundedAmountValue,
            refundTargetValue: recovered.attempts[0]?.amountValue,
          });
          yield* reconcileUnlimitedPassReleases({
            now: now.add({ minutes: 12 }),
            limit: 2,
          });
          const released = yield* readUnlimitedPassDays(purchase.id);
          expect(
            released.every(
              ({ reservationState }) => reservationState === "cancelled"
            )
          ).toBe(true);
          return;
        }
        // Resuming a recovery that already made the pass paid counts nothing
        // more. Its delivery has no invoice in this fixture.
        yield* handler
          .resumeRecovery({ orderId: purchase.id, paymentAttemptId: attemptId })
          .pipe(Effect.ignore);
        expect(paymentCompleted.mock.calls).toEqual([
          [
            {
              attempt: expect.objectContaining({
                id: attemptId,
                amount: price,
              }),
              timestamp: now,
            },
          ],
        ]);
        expect(recovered.order?.paymentState).toBe("paid");
        // The late recovery keeps the verified capture time.
        expect(recovered.order?.paidAt?.toString()).toBe(now.toString());
        expect(recovered.purchase?.status).toBe("active");
        expect(recovered.attempts[0]).toMatchObject({
          refundState: "not_required",
          refundTargetValue: null,
        });
        const confirmed = yield* readUnlimitedPassDays(purchase.id);
        expect(
          confirmed.map(({ reservationState }) => reservationState)
        ).toEqual(Array(unlimitedPassDays).fill("confirmed"));
        expect(
          confirmed.map(({ dotyposReservationId }) => dotyposReservationId)
        ).toEqual(
          replacementDays.map(
            ({ dotyposReservationId }) => dotyposReservationId
          )
        );
      }).pipe(Effect.provide(services))
    );
  }
);

it("requires a full refund for a verified superseded attempt without touching the winning attempt", async () => {
  const now = Temporal.Now.instant();
  const initialRecords = provider.reservations.size;
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now);
      const oldId = yield* recordAttempt(purchase.id, "expired", now);
      const newId = yield* recordAttempt(purchase.id, "expired", now);
      yield* db
        .update(orders)
        .set({ paymentState: "expired", activePaymentAttemptId: newId })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      const handler = yield* makeEntryPackOrderPaymentHandler;
      yield* handler.startRecovery({
        orderId: purchase.id,
        paymentAttemptId: oldId,
        providerOperationId: "late-old-operation",
        verifiedPaidAt: now,
      });
      const recovered = yield* readState(purchase.id);
      expect(recovered.order).toMatchObject({
        paymentState: "expired",
        activePaymentAttemptId: newId,
      });
      expect(recovered.attempts.find(({ id }) => id === oldId)).toMatchObject({
        state: "paid",
        refundState: "required",
        refundTargetValue: price.value,
      });
      expect(recovered.attempts.find(({ id }) => id === newId)?.state).toBe(
        "expired"
      );
      expect(provider.reservations.size).toBe(initialRecords);
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

it("keeps the renewal terms accepted at payment when that payment is recovered late", async () => {
  const now = Temporal.Now.instant().round({ smallestUnit: "millisecond" });
  renewalPreviewEnabled.mockReturnValue(true);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db, transaction } = yield* WorkspaceDatabase;
        const purchase = yield* recordPurchase(now, 745, "reserved-desk", true);
        const disclosure = yield* readUnlimitedAutoRenewalDisclosure(
          purchase
        ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
        assert(disclosure);
        const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
          purchase.quote
        );
        const attemptId = yield* recordAttempt(purchase.id, "expired", now);
        // The terms were published again after the customer had paid.
        const acceptedTermsHash = "a".repeat(64);
        yield* transaction(
          recordUnlimitedRenewalAgreement({
            accountId: purchase.buyerAccountId,
            paymentAttemptId: attemptId,
            disclosure: { ...disclosure, termsHash: acceptedTermsHash },
            quoteFingerprint: getPassPurchasePriceFingerprint(quote),
            acceptedAt: now,
            providerContractId: NexiContractIdSchema.make(
              `ur${attemptId.slice(0, 8)}`
            ),
          })
        );
        const readAgreement = Effect.map(
          db
            .select()
            .from(unlimitedRenewalAgreements)
            .where(eq(unlimitedRenewalAgreements.acceptedAttemptId, attemptId)),
          ([agreement]) => agreement
        );
        const accepted = yield* readAgreement;
        yield* db
          .update(orders)
          .set({ paymentState: "expired", activePaymentAttemptId: attemptId })
          .where(eq(orders.id, purchase.id));
        yield* settlePassPurchase(purchase.id);

        const handler = yield* makeEntryPackOrderPaymentHandler;
        // The pass is granted, then its receipt fails: no invoice data here.
        yield* Effect.result(
          handler.startRecovery({
            orderId: purchase.id,
            paymentAttemptId: attemptId,
            verifiedPaidAt: now,
          })
        );

        const recovered = yield* readState(purchase.id);
        expect(recovered.purchase?.status).toBe("active");
        expect(accepted?.termsHash).toBe(acceptedTermsHash);
        assert(accepted);
        // Activating the pass only names it as the one that renews next.
        expect(yield* readAgreement).toEqual({
          ...accepted,
          currentPassId: purchase.id,
        });
        expect(
          (yield* listUnlimitedAutoRenewals(purchase.holderAccountId)).get(
            purchase.id
          )?.status
        ).toBe("pending");
      }).pipe(Effect.provide(servicesFor(provider.service)))
    );
  } finally {
    renewalPreviewEnabled.mockReturnValue(false);
  }
});

it("refunds an earlier payment page of a pass staff cancelled without booking its days again", async () => {
  const now = Temporal.Now.instant().round({ smallestUnit: "millisecond" });
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 785);
      const earlierId = yield* recordAttempt(purchase.id, "expired", now);
      yield* createUnlimitedPassHolds(purchase);
      const paidId = yield* recordAttempt(purchase.id, "paid", now);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: paidId,
          paidAt: now,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* confirmUnlimitedPassDays(purchase);
      yield* settlePassPurchase(purchase.id, paidId);
      const [cancelled] = yield* db
        .update(passPurchases)
        .set({ status: "cancelled", accessEndsOn: purchase.validFrom })
        .where(eq(passPurchases.id, purchase.id))
        .returning();
      assert(cancelled);
      const isReleased = Effect.map(
        readUnlimitedPassDays(purchase.id),
        (days) =>
          days.every(({ reservationState }) => reservationState === "cancelled")
      );
      // The first days are still booked when the payment is reported.
      const recordsBefore = provider.reservations.size;
      const handler = yield* makeEntryPackOrderPaymentHandler;
      const report = handler.startRecovery({
        orderId: purchase.id,
        paymentAttemptId: earlierId,
        verifiedPaidAt: now,
      });
      yield* report;
      expect(yield* releaseUnlimitedPassDays(cancelled)).toEqual([]);
      yield* report;
      yield* handler.resumeRecovery({
        orderId: purchase.id,
        paymentAttemptId: earlierId,
      });

      const { attempts, purchase: ended } = yield* readState(purchase.id);
      expect(ended?.status).toBe("cancelled");
      expect(attempts.find(({ id }) => id === earlierId)).toMatchObject({
        state: "paid",
        refundState: "required",
        refundTargetValue: price.value,
      });
      expect(attempts.find(({ id }) => id === paidId)?.refundState).toBe(
        "not_required"
      );
      expect(yield* isReleased).toBe(true);
      expect(provider.reservations.size).toBe(recordsBefore);
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

it("preserves legacy full refund obligations after a partial refund record", async () => {
  const now = Temporal.Now.instant();
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 225);
      const attemptId = yield* recordAttempt(purchase.id, "paid", now);
      yield* db
        .update(orders)
        .set({
          paymentState: "expired",
          activePaymentAttemptId: attemptId,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* db
        .update(paymentAttempts)
        .set({
          refundState: "refunded",
          refundedAmountValue: 100_000,
          refundedAt: now,
        })
        .where(eq(paymentAttempts.id, attemptId));
      const recordsBefore = provider.reservations.size;
      const handler = yield* makeEntryPackOrderPaymentHandler;
      const registry = OrderPaymentHandlers.make(
        { "pass-purchase": handler },
        () => Effect.succeed("pass-purchase")
      );
      expect(
        yield* reconcilePassPurchases({
          now: now.add({ minutes: 6 }),
          limit: 1,
        }).pipe(Effect.provideService(OrderPaymentHandlers, registry))
      ).toMatchObject({ recoveriesRetried: 1 });
      const rejected = yield* readState(purchase.id);
      expect(rejected.order).toMatchObject({
        paymentState: "expired",
        paidAt: null,
      });
      expect(rejected.purchase?.status).toBe("void");
      expect(rejected.attempts[0]).toMatchObject({
        state: "paid",
        refundState: "required",
        refundTargetValue: price.value,
        refundedAmountValue: 100_000,
      });
      expect(provider.reservations.size).toBe(recordsBefore);
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

it("requires a full refund when the original holder cannot be readmitted", async () => {
  const now = Temporal.Now.instant();
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 90);
      const attemptId = yield* recordAttempt(purchase.id, "expired", now);
      yield* db
        .update(orders)
        .set({ paymentState: "expired", activePaymentAttemptId: attemptId })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* db
        .update(customerAccounts)
        .set({ deletedAt: now })
        .where(eq(customerAccounts.id, purchase.holderAccountId));
      const recordsBefore = provider.reservations.size;
      const handler = yield* makeEntryPackOrderPaymentHandler;
      yield* handler.startRecovery({
        orderId: purchase.id,
        paymentAttemptId: attemptId,
        verifiedPaidAt: now,
      });
      const rejected = yield* readState(purchase.id);
      expect(rejected.order?.paymentState).toBe("expired");
      expect(rejected.purchase?.status).toBe("void");
      expect(rejected.attempts[0]).toMatchObject({
        state: "paid",
        refundState: "required",
        refundTargetValue: price.value,
      });
      expect(provider.reservations.size).toBe(recordsBefore);
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

it("requires a full refund when the holder is deleted after replacement holds are stored", async () => {
  const now = Temporal.Now.instant();
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 150);
      const attemptId = yield* recordAttempt(purchase.id, "expired", now);
      yield* db
        .update(orders)
        .set({
          paymentState: "expired",
          activePaymentAttemptId: attemptId,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      const handler = yield* makeEntryPackOrderPaymentHandler;
      const interrupted = yield* Effect.result(
        handler.startRecovery({
          orderId: purchase.id,
          paymentAttemptId: attemptId,
          verifiedPaidAt: now,
        })
      );
      expect(interrupted).toMatchObject({
        failure: { _tag: "DotyposRejected", operation: "getReservationsByIds" },
      });
      const replacementDays = yield* readUnlimitedPassDays(purchase.id);
      expect(replacementDays).toHaveLength(unlimitedPassDays);
      expect(
        replacementDays.every(
          ({ reservationState }) => reservationState === "held"
        )
      ).toBe(true);

      yield* db
        .update(customerAccounts)
        .set({ deletedAt: now })
        .where(eq(customerAccounts.id, purchase.holderAccountId));
      const resumed = yield* Effect.result(
        handler.resumeRecovery({
          orderId: purchase.id,
          paymentAttemptId: attemptId,
        })
      );
      const rejected = yield* readState(purchase.id);
      expect(rejected.order?.paymentState).toBe("expired");
      expect(rejected.purchase?.status).toBe("void");
      expect(rejected.attempts[0]).toMatchObject({
        state: "paid",
        refundState: "required",
        refundTargetValue: price.value,
      });
      expect(resumed).toMatchObject({ success: true });

      yield* reconcileUnlimitedPassReleases({ now, limit: 2 });
      expect(
        (yield* readUnlimitedPassDays(purchase.id)).every(
          ({ reservationState }) => reservationState === "cancelled"
        )
      ).toBe(true);
    }).pipe(
      Effect.provide(servicesFor(withInterruptedHoldRead(provider.service)))
    )
  );
});

for (const tier of ["open-space", "reserved-desk"] as const) {
  it(`requires a full refund when the first ${tier} service day ends during recovery`, async () => {
    const start = getCurrentWorkspaceDate().add({ days: 190 });
    const endsAt = Temporal.Instant.from(
      getCoworkReservationInterval(tier, start.toString()).endsAt
    );
    const beforeClosing = endsAt.subtract({ minutes: 2 });
    const services = servicesFor({
      ...provider.service,
      getReservationsByIds: (ids, options) =>
        provider.service
          .getReservationsByIds(ids, options)
          .pipe(Effect.tap(() => TestClock.setTime(endsAt.epochMilliseconds))),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(beforeClosing.epochMilliseconds);
        const { db } = yield* WorkspaceDatabase;
        const purchase = yield* recordPurchase(beforeClosing, 0, tier);
        const attemptId = yield* recordAttempt(
          purchase.id,
          "expired",
          beforeClosing
        );
        yield* createUnlimitedPassHolds(purchase);
        yield* db
          .update(orders)
          .set({
            paymentState: "expired",
            activePaymentAttemptId: attemptId,
          })
          .where(eq(orders.id, purchase.id));
        const handler = yield* makeEntryPackOrderPaymentHandler;
        yield* handler.startRecovery({
          orderId: purchase.id,
          paymentAttemptId: attemptId,
          verifiedPaidAt: beforeClosing,
        });
        const rejected = yield* readState(purchase.id);
        expect(rejected.order?.paymentState).toBe("expired");
        expect(rejected.purchase?.status).toBe("void");
        expect(rejected.attempts[0]).toMatchObject({
          state: "paid",
          refundState: "required",
          refundTargetValue: price.value,
        });
        yield* reconcileUnlimitedPassReleases({ now: endsAt, limit: 2 });
      }).pipe(Effect.provide(Layer.merge(services, TestClock.layer())))
    );
  });
}

it("rechecks the first service day before activation after provider confirmation", async () => {
  const start = getCurrentWorkspaceDate().add({ days: 265 });
  const endsAt = Temporal.Instant.from(
    getCoworkReservationInterval("open-space", start.toString()).endsAt
  );
  const beforeClosing = endsAt.subtract({ minutes: 2 });
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      yield* TestClock.setTime(beforeClosing.epochMilliseconds);
      const purchase = yield* recordPurchase(beforeClosing, 0, "open-space");
      const paidId = yield* recordAttempt(purchase.id, "paid", beforeClosing);
      yield* createUnlimitedPassHolds(purchase);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: paidId,
          paidAt: beforeClosing,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* confirmUnlimitedPassDays(purchase);
      yield* TestClock.setTime(endsAt.epochMilliseconds);

      expect(yield* settlePassPurchase(purchase.id, paidId)).toBeUndefined();
      const rejected = yield* readState(purchase.id);
      expect(rejected.purchase?.status).toBe("void");
      expect(rejected.order?.fulfillmentState).toBe("failed");
      expect(rejected.attempts[0]).toMatchObject({
        refundState: "required",
        refundTargetValue: price.value,
      });
      yield* reconcileUnlimitedPassReleases({ now: endsAt, limit: 2 });
    }).pipe(
      Effect.provide(
        Layer.merge(servicesFor(provider.service), TestClock.layer())
      )
    )
  );
});

it("requires a full refund if the holder is tombstoned during provider confirmation", async () => {
  const now = Temporal.Now.instant();
  const purchase = await Effect.runPromise(
    recordPurchase(now, 425).pipe(
      Effect.provide(requireTestDatabase(database).layer)
    )
  );
  const tombstoneHolder = Effect.gen(function* () {
    const { db } = yield* WorkspaceDatabase;
    yield* db
      .update(customerAccounts)
      .set({ deletedAt: now })
      .where(eq(customerAccounts.id, purchase.holderAccountId));
  }).pipe(Effect.provide(requireTestDatabase(database).layer), Effect.orDie);
  let confirmations = 0;
  const services = servicesFor({
    ...provider.service,
    setReservationStatusIf: (input) =>
      provider.service.setReservationStatusIf(input).pipe(
        Effect.tap(() => {
          if (input.status !== "CONFIRMED") return Effect.void;
          confirmations++;
          return confirmations === 1 ? tombstoneHolder : Effect.void;
        })
      ),
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const attemptId = yield* recordAttempt(purchase.id, "paid", now);
      yield* createUnlimitedPassHolds(purchase);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: attemptId,
          paidAt: now,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);

      const handler = yield* makeEntryPackOrderPaymentHandler;
      yield* handler.fulfill(purchase.id);

      expect(confirmations).toBe(unlimitedPassDays);
      const rejected = yield* readState(purchase.id);
      expect(rejected.purchase?.status).toBe("void");
      expect(rejected.order).toMatchObject({
        paymentState: "paid",
        fulfillmentState: "failed",
        fulfillmentFailureCode: "unlimited_pass_holder_unavailable",
      });
      expect(rejected.attempts[0]).toMatchObject({
        refundState: "required",
        refundTargetValue: price.value,
      });
      yield* reconcileUnlimitedPassReleases({ now, limit: 2 });
      expect(
        (yield* readUnlimitedPassDays(purchase.id)).every(
          ({ reservationState }) => reservationState === "cancelled"
        )
      ).toBe(true);
    }).pipe(Effect.provide(services))
  );
});

for (const timing of ["before", "during"] as const) {
  it(`requires a full refund when the first day closes ${timing} a failing confirmation`, async () => {
    const start = getCurrentWorkspaceDate().add({ days: 300 });
    const endsAt = Temporal.Instant.from(
      getCoworkReservationInterval("open-space", start.toString()).endsAt
    );
    const beforeClosing = endsAt.subtract({ minutes: 2 });
    let confirmations = 0;
    const services = servicesFor({
      ...provider.service,
      setReservationStatusIf: (input) =>
        Effect.gen(function* () {
          if (input.status === "CANCELLED")
            return yield* provider.service.setReservationStatusIf(input);
          confirmations += 1;
          yield* TestClock.setTime(endsAt.epochMilliseconds);
          return yield* new DotyposRejected({
            operation: "setReservationStatusIf",
            reason: "invalid-response",
          });
        }),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* WorkspaceDatabase;
        yield* TestClock.setTime(beforeClosing.epochMilliseconds);
        const purchase = yield* recordPurchase(beforeClosing, 0, "open-space");
        const attemptId = yield* recordAttempt(
          purchase.id,
          "paid",
          beforeClosing
        );
        yield* createUnlimitedPassHolds(purchase);
        yield* db
          .update(orders)
          .set({
            paymentState: "paid",
            activePaymentAttemptId: attemptId,
            paidAt: beforeClosing,
          })
          .where(eq(orders.id, purchase.id));
        yield* settlePassPurchase(purchase.id);
        if (timing === "before")
          yield* TestClock.setTime(endsAt.epochMilliseconds);
        const handler = yield* makeEntryPackOrderPaymentHandler;
        const fulfillment = yield* Effect.result(handler.fulfill(purchase.id));

        const rejected = yield* readState(purchase.id);
        expect(rejected.purchase?.status).toBe("void");
        expect(rejected.order?.fulfillmentState).toBe("failed");
        expect(rejected.attempts[0]).toMatchObject({
          refundState: "required",
          refundTargetValue: price.value,
        });
        expect(confirmations > 0).toBe(timing === "during");
        expect(fulfillment).toMatchObject({ _tag: "Success" });
        yield* reconcileUnlimitedPassReleases({ now: endsAt, limit: 2 });
      }).pipe(Effect.provide(Layer.merge(services, TestClock.layer())))
    );
  });
}

it("rechecks a refund recorded after provider confirmation before first activation", async () => {
  const now = Temporal.Now.instant();
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 45);
      const paidId = yield* recordAttempt(purchase.id, "paid", now);
      yield* createUnlimitedPassHolds(purchase);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: paidId,
          paidAt: now,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      expect(yield* canConfirmUnlimitedPass(purchase.id, paidId)).toBe(true);
      yield* confirmUnlimitedPassDays(purchase);
      yield* db
        .update(paymentAttempts)
        .set({
          refundState: "refunded",
          refundedAmountValue: price.value,
          refundedAt: now,
        })
        .where(eq(paymentAttempts.id, paidId));

      expect(yield* settlePassPurchase(purchase.id, paidId)).toBeUndefined();
      const ended = yield* readState(purchase.id);
      expect(ended.purchase?.status).toBe("void");
      expect(ended.order?.fulfillmentState).toBe("failed");
      yield* reconcileUnlimitedPassReleases({ now, limit: 2 });
      expect(
        (yield* readUnlimitedPassDays(purchase.id)).every(
          (day) =>
            day.dotyposReservationId !== null &&
            provider.reservations.get(day.dotyposReservationId)?.status ===
              "CANCELLED"
        )
      ).toBe(true);
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

/** A sender that, like Resend, refuses changed content under a known key. */
const makeIdempotentSend = () => {
  const acceptance = {
    id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
    status: "sent" as const,
    provider: "fixture",
    timestamp: new Date(),
  };
  const accepted = new Map<string, string>();
  const send = mock<typeof EmailServiceTag.Service.send>((message) => {
    const key = message.idempotencyKey;
    if (!key) return Effect.fail(new EmailServiceError("Missing fixture key."));
    const payload = JSON.stringify(message);
    const previous = accepted.get(key);
    if (previous !== undefined && previous !== payload)
      return Effect.fail(
        new EmailServiceError("Synthetic idempotency conflict.")
      );
    if (previous === undefined) accepted.set(key, payload);
    return Effect.succeed(acceptance);
  });
  return { accepted, send };
};

/** The receipt is sent, but Workspace can't record it. */
const rejectReceiptAcknowledgment = <A, E, R>(
  fulfillment: Effect.Effect<A, E, R>
) =>
  Effect.promise(() =>
    requireTestDatabase(database).pool.query(`
      create function reject_receipt_acknowledgment() returns trigger
      language plpgsql as $$
      begin
        if new.fulfillment_state = 'awaiting_delivery' then
          raise exception 'fixture receipt acknowledgment failure';
        end if;
        return new;
      end;
      $$;
      create trigger reject_receipt_acknowledgment before update on orders
      for each row execute function reject_receipt_acknowledgment();
    `)
  ).pipe(
    Effect.andThen(fulfillment),
    Effect.ensuring(
      Effect.promise(() =>
        requireTestDatabase(database).pool.query(
          `drop trigger reject_receipt_acknowledgment on orders;
           drop function reject_receipt_acknowledgment();`
        )
      )
    ),
    Effect.result
  );

const assertReceiptReplay = async (
  adjustment: "validity" | "validity and holder"
) => {
  const reassigned = adjustment === "validity and holder";
  const fixture = reassigned ? "reassigned" : "shortened";
  const now = Temporal.Now.instant();
  const buyerEmail = testEmailAddress(`cancelled-unlimited-buyer-${fixture}`);
  const holderEmail = testEmailAddress(`cancelled-unlimited-holder-${fixture}`);
  const invoiceId = invoiceIdSchema.make(crypto.randomUUID());
  const { accepted, send: confirmation } = makeIdempotentSend();
  const deliverInvoice = mock(() =>
    Effect.succeed({ status: "delivered" as const, changed: true })
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, reassigned ? 380 : 345);
      const holderAccountId = customerAccountIdSchema.make(crypto.randomUUID());
      yield* db.insert(customerAccounts).values({
        id: holderAccountId,
        dotyposCustomerId: reassigned ? customerId : null,
      });
      yield* db.insert(authUser).values([
        {
          id: purchase.buyerAccountId,
          email: buyerEmail,
          name: "Synthetic Buyer",
          emailVerified: true,
        },
        {
          id: holderAccountId,
          email: holderEmail,
          name: "Synthetic Holder",
          emailVerified: true,
        },
      ]);
      yield* db
        .update(passPurchases)
        .set({ holderAccountId })
        .where(eq(passPurchases.id, purchase.id));
      const attemptId = yield* recordAttempt(purchase.id, "paid", now);
      yield* createUnlimitedPassHolds(purchase);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: attemptId,
          paidAt: now,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* confirmUnlimitedPassDays(purchase);
      const active = yield* settlePassPurchase(purchase.id, attemptId);
      expect(active).toMatchObject({ status: "active", holderAccountId });
      expect(active?.giftIssuedAt).not.toBeNull();
      yield* db
        .update(entryPackGiftInvitations)
        .set({
          nextAttemptAt: now.add({ minutes: 10 }),
          confirmationInvited: !reassigned,
        })
        .where(eq(entryPackGiftInvitations.orderId, purchase.id));

      const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
        purchase.quote
      );
      const issueInvoice = mock<
        typeof InvoiceRepository.Service.issueEntryPack
      >(() => Effect.succeed(invoiceId));
      const invoiceUnavailable = () =>
        Effect.fail(
          new AccountingRecordUnavailable({
            operation: "load",
            reference: { type: "paymentAttemptId", id: attemptId },
            message: "Synthetic invoice issuance failure.",
          })
        );
      issueInvoice
        .mockImplementationOnce(invoiceUnavailable)
        .mockImplementationOnce(invoiceUnavailable);
      const handler = yield* makeEntryPackOrderPaymentHandler.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(AccountingDocumentSnapshots, {
              findPassPurchase: () =>
                Effect.succeed({
                  orderId: purchase.id,
                  dotyposCustomerId: customerId,
                  locale: purchase.locale,
                  serviceDate: purchase.validFrom,
                  supplier: workspaceAccountingSupplier,
                  buyer: { kind: "person", legalName: "Synthetic Buyer" },
                  billing: {
                    purpose: "personal",
                    invoice: "requested",
                    address: {
                      line1: "Synthetic Street 1",
                      city: "Praha",
                      postalCode: "180 00",
                      country: "CZ",
                    },
                  },
                  delivery: { email: buyerEmail },
                  product: { kind: "unlimited", tier: "reserved-desk" },
                  quote,
                }),
            }),
            Layer.mock(EmailConfigTag, {
              defaultFrom: { email: buyerEmail },
            }),
            Layer.mock(EmailServiceTag, { send: confirmation }),
            Layer.mock(InvoiceRepository, { issueEntryPack: issueInvoice }),
            Layer.mock(InvoiceEmailDeliveryService, {
              deliverByInvoiceId: deliverInvoice,
            }),
            Layer.mock(InvoiceEmailDeliveryRepository, {
              status: () =>
                Effect.succeed(
                  new Map([
                    [
                      invoiceId,
                      {
                        customer: "accepted",
                        internal: "accepted",
                        needsAttention: false,
                        sentTo: ["customer", "internal"],
                      },
                    ],
                  ])
                ),
            })
          )
        )
      );

      const interrupted = yield* rejectReceiptAcknowledgment(
        handler.fulfill(purchase.id)
      );
      expect(interrupted._tag).toBe("Failure");
      expect(confirmation).toHaveBeenCalledTimes(1);
      expect((yield* readState(purchase.id)).order?.fulfillmentState).toBe(
        "not_started"
      );

      const start = Temporal.PlainDate.from(purchase.validFrom);
      const validUntil = date(start.add({ days: 7 }));
      const adjust = (
        change: Parameters<typeof beginUnlimitedPassChange>[0]["change"]
      ) =>
        beginUnlimitedPassChange({
          passId: purchase.id,
          requestId: crypto.randomUUID(),
          reason: "Synthetic pass adjustment",
          change,
        }).pipe(
          Effect.provideService(CurrentAdministrator, {
            accountId: purchase.buyerAccountId,
            email: buyerEmail,
          }),
          Effect.flatMap(completePassChange),
          Effect.tap((record) =>
            Effect.sync(() => expect(record.completedAt).not.toBeNull())
          )
        );
      yield* adjust({
        _tag: "validity",
        expectedValidUntil: purchase.validUntil,
        lastDay: date(start.add({ days: 6 })),
        refundValue: 0,
      });
      if (reassigned) {
        const buyerHolderCustomerId = DotyposCustomerIdSchema.make("97641");
        yield* db
          .update(customerAccounts)
          .set({ dotyposCustomerId: buyerHolderCustomerId })
          .where(eq(customerAccounts.id, purchase.buyerAccountId));
        yield* db
          .update(entryPackGiftInvitations)
          .set({
            sentAt: now,
            nextAttemptAt: null,
            keyId: sealedStateKeyIdSchema.make("fixture"),
          })
          .where(eq(entryPackGiftInvitations.orderId, purchase.id));
        for (const [replacementHolderId, replacementCustomerId] of [
          [purchase.buyerAccountId, buyerHolderCustomerId],
          [holderAccountId, customerId],
          [purchase.buyerAccountId, buyerHolderCustomerId],
        ] as const) {
          const { purchase: current } = yield* readState(purchase.id);
          if (!current) throw new Error("Missing fixture purchase");
          yield* adjust({
            _tag: "reassign",
            expectedHolderAccountId: current.holderAccountId,
            expectedHolderVersion: current.holderVersion,
            holderAccountId: replacementHolderId,
            holderCustomerId: replacementCustomerId,
          });
        }
      }
      yield* adjust({
        _tag: "cancel",
        expectedValidUntil: validUntil,
        refundValue: 0,
        sendCancellationEmail: false,
      });
      const cancelled = {
        status: "cancelled",
        accessEndsOn: purchase.validFrom,
      } as const;
      const released = yield* readUnlimitedPassDays(purchase.id);
      expect(released).toHaveLength(unlimitedPassDays);
      expect(
        released.every((day) => day.reservationState === "cancelled")
      ).toBe(true);

      const expiredAttemptId = yield* recordAttempt(
        purchase.id,
        "expired",
        now
      );
      yield* db
        .update(orders)
        .set({ activePaymentAttemptId: expiredAttemptId })
        .where(eq(orders.id, purchase.id));
      const unverified = yield* Effect.result(handler.fulfill(purchase.id));
      expect(unverified).toMatchObject({
        _tag: "Failure",
        failure: {
          message: "Cancelled Unlimited pass has no active paid attempt.",
        },
      });
      expect(confirmation).toHaveBeenCalledTimes(1);
      expect(issueInvoice).toHaveBeenCalledTimes(1);
      yield* db
        .update(orders)
        .set({ activePaymentAttemptId: attemptId })
        .where(eq(orders.id, purchase.id));

      const first = yield* Effect.result(handler.fulfill(purchase.id));
      expect(first).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AccountingRecordUnavailable" },
      });
      const [[originalReceipt], [replayedReceipt]] = confirmation.mock.calls;
      expect(originalReceipt?.html?.includes(holderEmail)).toBe(true);
      expect(
        JSON.stringify(replayedReceipt) === JSON.stringify(originalReceipt)
      ).toBe(true);
      expect((yield* readState(purchase.id)).order?.fulfillmentState).toBe(
        "awaiting_delivery"
      );
      yield* handler.fulfill(purchase.id);
      yield* handler.fulfill(purchase.id);

      const state = yield* readState(purchase.id);
      expect(state.order).toMatchObject({
        paymentState: "paid",
        fulfillmentState: "fulfilled",
      });
      expect(state.purchase).toMatchObject({
        ...cancelled,
        validUntil,
        ...(reassigned
          ? {
              holderAccountId: purchase.buyerAccountId,
              holderVersion: 3,
              giftIssuedAt: null,
            }
          : { holderAccountId, giftIssuedAt: active?.giftIssuedAt }),
      });
      expect(yield* readUnlimitedPassDays(purchase.id)).toEqual(released);
      const [invitation] = yield* db
        .select()
        .from(entryPackGiftInvitations)
        .where(eq(entryPackGiftInvitations.orderId, purchase.id));
      expect(invitation).toMatchObject({
        nextAttemptAt: null,
        confirmationInvited: !reassigned,
      });
      expect(confirmation).toHaveBeenCalledTimes(2);
      expect(accepted.size).toBe(1);
      expect(confirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          to: { email: buyerEmail },
          idempotencyKey: `entry-pack-purchase:${purchase.id}`,
        })
      );
      expect(issueInvoice).toHaveBeenCalledTimes(3);
      expect(issueInvoice).toHaveBeenCalledWith({
        orderId: purchase.id,
        paymentAttemptId: attemptId,
      });
      expect(deliverInvoice).toHaveBeenCalledTimes(1);
    }).pipe(
      Effect.provide(
        Layer.merge(
          servicesFor(provider.service),
          Layer.mock(PassReservationCanceller, {})
        )
      )
    )
  );
};

it.each(["validity", "validity and holder"] as const)(
  "replays the accepted buyer receipt after changing Unlimited %s and cancelling",
  assertReceiptReplay
);

it.each([
  ["staff move its first day", "moved", 700],
  ["it is cancelled", "cancelled", 740],
  ["Dotypos can't be read", "unreadable", 780],
] as const)(
  "replays the accepted receipt of a pass bought for oneself after %s",
  async (_label, change, startOffset) => {
    const now = Temporal.Now.instant();
    const buyerEmail = testEmailAddress(`own-unlimited-buyer-${change}`);
    const { accepted, send } = makeIdempotentSend();
    const otherTable = {
      ...table,
      id: DotyposTableIdSchema.make("43"),
      name: "Synthetic other desk",
    };
    let unreadable = false;
    const readable = <A, E, R>(
      operation: "getTables" | "getReservationsByIds",
      read: Effect.Effect<A, E, R>
    ) =>
      Effect.suspend(
        (): Effect.Effect<A, E | DotyposUnavailable, R> =>
          unreadable
            ? Effect.fail(
                new DotyposUnavailable({ operation, reason: "transport" })
              )
            : read
      );
    const dotypos: typeof provider.service = {
      ...provider.service,
      getTables: () =>
        readable("getTables", Effect.succeed([table, otherTable])),
      getReservationsByIds: (...input) =>
        readable(
          "getReservationsByIds",
          provider.service.getReservationsByIds(...input)
        ),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* WorkspaceDatabase;
        const purchase = yield* recordPurchase(now, startOffset);
        yield* db.insert(authUser).values({
          id: purchase.buyerAccountId,
          email: buyerEmail,
          name: "Synthetic Buyer",
          emailVerified: true,
        });
        const attemptId = yield* recordAttempt(purchase.id, "paid", now);
        yield* createUnlimitedPassHolds(purchase);
        yield* db
          .update(orders)
          .set({
            paymentState: "paid",
            activePaymentAttemptId: attemptId,
            paidAt: now,
          })
          .where(eq(orders.id, purchase.id));
        yield* settlePassPurchase(purchase.id);
        yield* confirmUnlimitedPassDays(purchase);
        const active = yield* settlePassPurchase(purchase.id, attemptId);
        expect(active).toMatchObject({
          status: "active",
          holderAccountId: purchase.buyerAccountId,
          giftIssuedAt: null,
        });
        const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
          purchase.quote
        );
        const handler = yield* makeEntryPackOrderPaymentHandler.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(AccountingDocumentSnapshots, {
                findPassPurchase: () =>
                  Effect.succeed({
                    orderId: purchase.id,
                    dotyposCustomerId: customerId,
                    locale: purchase.locale,
                    serviceDate: purchase.validFrom,
                    supplier: workspaceAccountingSupplier,
                    buyer: { kind: "person", legalName: "Synthetic Buyer" },
                    billing: defaultReservationBillingSelection,
                    delivery: { email: buyerEmail },
                    product: { kind: "unlimited", tier: "reserved-desk" },
                    quote,
                  }),
              }),
              Layer.mock(EmailConfigTag, {
                defaultFrom: { email: testEmailAddress("pass-sender") },
              }),
              Layer.mock(EmailServiceTag, { send }),
              Layer.mock(InvoiceRepository, {
                issueEntryPack: () => Effect.succeed(null),
              })
            )
          )
        );

        const interrupted = yield* rejectReceiptAcknowledgment(
          handler.fulfill(purchase.id)
        );
        expect(interrupted._tag).toBe("Failure");
        expect(send).toHaveBeenCalledTimes(1);

        if (change === "moved") {
          const [firstDay] = yield* readUnlimitedPassDays(purchase.id);
          assert(firstDay?.dotyposReservationId);
          const booking = provider.reservations.get(
            firstDay.dotyposReservationId
          );
          assert(booking);
          provider.reservations.set(firstDay.dotyposReservationId, {
            ...booking,
            _tableId: otherTable.id,
          });
        }
        if (change === "cancelled") {
          yield* beginUnlimitedPassChange({
            passId: purchase.id,
            requestId: crypto.randomUUID(),
            reason: "Synthetic cancellation",
            change: {
              _tag: "cancel",
              expectedValidUntil: purchase.validUntil,
              refundValue: 0,
              sendCancellationEmail: false,
            },
          }).pipe(
            Effect.provideService(CurrentAdministrator, {
              accountId: purchase.buyerAccountId,
              email: buyerEmail,
            }),
            Effect.flatMap(completePassChange)
          );
        }
        unreadable = change === "unreadable";

        yield* handler.fulfill(purchase.id);
        expect(send).toHaveBeenCalledTimes(2);
        expect(accepted.size).toBe(1);
        expect((yield* readState(purchase.id)).order?.fulfillmentState).toBe(
          "fulfilled"
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            servicesFor(dotypos),
            Layer.mock(PassReservationCanceller, {})
          )
        )
      )
    );
  }
);

it("rolls back failed expiry settlement and repairs an already split expiry on the next run", async () => {
  const now = Temporal.Now.instant();
  const old = now.subtract({ hours: 1 });
  const services = servicesFor(provider.service);
  const { first, split } = await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const first = yield* recordPurchase(old, 70);
      const split = yield* recordPurchase(old, 105);
      yield* db
        .update(orders)
        .set({ paymentState: "expired" })
        .where(eq(orders.id, split.id));
      return { first, split };
    }).pipe(Effect.provide(services))
  );
  await requireTestDatabase(database).pool.query(`
    create function reject_unlimited_expiry() returns trigger
    language plpgsql as $$
    begin
      if new.status = 'void' then
        raise exception 'fixture expiry settlement failure';
      end if;
      return new;
    end;
    $$;
    create trigger reject_unlimited_expiry before update on pass_purchases
    for each row execute function reject_unlimited_expiry();
  `);
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      WorkspaceDatabase | DotyposService | WorkspaceDatabaseAdvisoryLock
    >
  ) => Effect.runPromise(effect.pipe(Effect.provide(services)));
  try {
    await run(reconcileUnlimitedPassReleases({ now, limit: 2 }));
    const unpaid = await run(readState(first.id));
    expect(unpaid.order?.paymentState).toBe("not_started");
    expect(unpaid.purchase?.status).toBe("pending_payment");
    const interrupted = await run(readState(split.id));
    expect(interrupted.order?.paymentState).toBe("expired");
    expect(interrupted.purchase?.status).toBe("pending_payment");
  } finally {
    await requireTestDatabase(database).pool.query(
      "drop trigger reject_unlimited_expiry on pass_purchases"
    );
  }
  expect(await run(reconcileUnlimitedPassReleases({ now, limit: 2 }))).toBe(2);
  for (const purchase of [first, split]) {
    expect((await run(readState(purchase.id))).purchase?.status).toBe("void");
    expect(
      (await run(readUnlimitedPassDays(purchase.id))).every(
        (day) =>
          day.paymentState === "expired" &&
          day.reservationState === "hold_expired"
      )
    ).toBe(true);
  }
});

it("reconciles only the service dates after access ends on a withdrawn pass", async () => {
  const now = Temporal.Now.instant();
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const purchase = yield* recordPurchase(now, 0);
      const paidId = yield* recordAttempt(purchase.id, "paid", now);
      yield* createUnlimitedPassHolds(purchase);
      yield* db
        .update(orders)
        .set({
          paymentState: "paid",
          activePaymentAttemptId: paidId,
          paidAt: now,
        })
        .where(eq(orders.id, purchase.id));
      yield* settlePassPurchase(purchase.id);
      yield* confirmUnlimitedPassDays(purchase);
      expect((yield* settlePassPurchase(purchase.id, paidId))?.status).toBe(
        "active"
      );
      yield* db
        .update(passPurchases)
        .set({
          status: "withdrawn",
          accessEndsOn: date(getCurrentWorkspaceDate(now).add({ days: 1 })),
        })
        .where(eq(passPurchases.id, purchase.id));
      yield* db
        .update(paymentAttempts)
        .set({ refundState: "required", refundTargetValue: 100_000 })
        .where(eq(paymentAttempts.id, paidId));

      expect(yield* reconcileUnlimitedPassReleases({ now, limit: 2 })).toBe(1);
      expect(yield* reconcileUnlimitedPassReleases({ now, limit: 2 })).toBe(0);
      const days = yield* readUnlimitedPassDays(purchase.id);
      expect(days[0]?.reservationState).toBe("confirmed");
      expect(
        days
          .slice(1)
          .every(({ reservationState }) => reservationState === "cancelled")
      ).toBe(true);
      expect((yield* readState(purchase.id)).purchase?.status).toBe(
        "withdrawn"
      );

      // An interrupted release had claimed a day staff have since moved back
      // to a date the member keeps.
      const [kept] = days;
      assert(kept?.dotyposReservationId);
      yield* db
        .update(workspaceReservations)
        .set({ reservationState: "cancelling" })
        .where(eq(workspaceReservations.id, kept.id));
      expect(yield* reconcileUnlimitedPassReleases({ now, limit: 2 })).toBe(1);
      expect(yield* reconcileUnlimitedPassReleases({ now, limit: 2 })).toBe(0);
      expect((yield* readUnlimitedPassDays(purchase.id))[0]).toMatchObject({
        reservationState: "confirmed",
      });
      expect(provider.reservations.get(kept.dotyposReservationId)?.status).toBe(
        "CONFIRMED"
      );
    }).pipe(Effect.provide(servicesFor(provider.service)))
  );
});

for (const earlyStartConsent of [true, false] as const) {
  it(`fulfills an Unlimited purchase email with the early-start notice only when legal evidence records it (${earlyStartConsent})`, async () => {
    const now = Temporal.Now.instant();
    const locale = "cs-CZ" as const;
    const buyerEmail = testEmailAddress(
      `unlimited-early-start-${earlyStartConsent ? "yes" : "no"}`
    );
    const delivered: Array<{ html?: string; text?: string }> = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const { db, transaction } = yield* WorkspaceDatabase;
        const accountId = customerAccountIdSchema.make(crypto.randomUUID());
        yield* db.insert(customerAccounts).values({ id: accountId });
        yield* db.insert(authUser).values({
          id: accountId,
          name: "Synthetic Buyer",
          email: buyerEmail,
          emailVerified: true,
        });

        const start = getCurrentWorkspaceDate(now).add({
          days: earlyStartConsent ? 2 : 20,
        });
        const purchase = yield* transaction(
          recordUnlimitedPassOrder({
            orderId: orderIdSchema.make(crypto.randomUUID()),
            locale,
            buyer: { accountId, customerId },
            holder: { accountId, customerId },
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
              tableId,
            })),
          })
        );

        const evidence = yield* LegalEvidenceEventRepository;
        yield* evidence.recordMany(
          Object.values(
            makePaymentSubmitDocumentEvidence(
              getPublishedPaymentDocuments(locale, false),
              {
                acceptedAt: now.toString(),
                locale,
                earlyPerformanceConsent: earlyStartConsent,
              }
            )
          ).map((record) => ({ orderId: purchase.id, evidence: record }))
        );

        const attemptId = yield* recordAttempt(purchase.id, "paid", now);
        yield* createUnlimitedPassHolds(purchase);
        yield* db
          .update(orders)
          .set({
            paymentState: "paid",
            activePaymentAttemptId: attemptId,
            paidAt: now,
          })
          .where(eq(orders.id, purchase.id));
        yield* settlePassPurchase(purchase.id);
        yield* confirmUnlimitedPassDays(purchase);
        yield* settlePassPurchase(purchase.id, attemptId);

        const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
          purchase.quote
        );
        const handler = yield* makeEntryPackOrderPaymentHandler.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(AccountingDocumentSnapshots, {
                findPassPurchase: () =>
                  Effect.succeed({
                    orderId: purchase.id,
                    dotyposCustomerId: customerId,
                    locale,
                    serviceDate: purchase.validFrom,
                    supplier: workspaceAccountingSupplier,
                    buyer: { kind: "person", legalName: "Synthetic Buyer" },
                    billing: defaultReservationBillingSelection,
                    delivery: { email: buyerEmail },
                    product: { kind: "unlimited", tier: "reserved-desk" },
                    quote,
                  }),
              }),
              Layer.mock(EmailConfigTag, {
                defaultFrom: { email: testEmailAddress("pass-sender") },
              }),
              Layer.mock(EmailServiceTag, {
                send: (message) =>
                  Effect.sync(() => {
                    delivered.push({ html: message.html, text: message.text });
                    return {
                      id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
                      status: "sent" as const,
                      provider: "fixture",
                      timestamp: new Date(now.epochMilliseconds),
                    };
                  }),
              }),
              Layer.mock(InvoiceRepository, {
                issueEntryPack: () => Effect.succeed(null),
              })
            )
          )
        );

        yield* handler.fulfill(purchase.id);
      }).pipe(
        Effect.provide(
          Layer.merge(
            servicesFor(provider.service),
            LegalEvidenceEventRepository.Default.pipe(
              Layer.provide(requireTestDatabase(database).layer)
            )
          )
        )
      )
    );

    expect(delivered).toHaveLength(1);
    const [message] = delivered;
    expect(message?.html).toContain(m.unlimitedPassEmailOpen({}, { locale }));
    expect(message?.html).not.toContain(m.passEmailOpen({}, { locale }));
    expect(message?.text).not.toContain(m.passEmailEarlyStart({}, { locale }));
    const unlimitedEarlyStart = m.unlimitedPassEmailEarlyStart({}, { locale });
    if (earlyStartConsent) {
      expect(message?.text).toContain(unlimitedEarlyStart);
    } else {
      expect(message?.text).not.toContain(unlimitedEarlyStart);
    }
  });
}

for (const [result, year, customer] of [
  ["paid", 2034, "901234"],
  ["failed", 2035, "901235"],
  ["lost-hold", 2036, "901236"],
] as const) {
  it(
    {
      paid: "reconciles an ambiguous scheduled payment once and delivers distinct business invoices across renewals",
      failed:
        "reconciles a failed scheduled payment without resubmitting or invoicing",
      "lost-hold":
        "refuses a scheduled charge when the first desk hold is lost during reservation",
    }[result],
    async () => {
      const declined = result === "failed";
      const loseHold = result === "lost-hold";
      let firstHold: DotyposReservationId | undefined;
      let created = 0;
      const racingProvider: typeof provider.service = {
        ...provider.service,
        createReservation: (...args) =>
          provider.service.createReservation(...args).pipe(
            Effect.tap((row) =>
              Effect.gen(function* () {
                created++;
                if (created === unlimitedPassDays + 1) firstHold = row.id;
                if (created === 2 * unlimitedPassDays && firstHold)
                  yield* provider.service.cancelReservation(firstHold);
              })
            )
          ),
      };
      let messageContent = "";
      const initial = Temporal.Instant.from(`${year}-01-01T10:00:00Z`);
      const suite = requireTestDatabase(database);
      const scheduledCustomer = DotyposCustomerIdSchema.make(customer);
      const contractId = NexiContractIdSchema.make(`urnew${year}`);
      const originalContractId = NexiContractIdSchema.make(`urold${year}`);
      const chargedContracts: string[] = [];
      const submitted: string[] = [];
      const reads: string[] = [];
      let settled = false;
      let amount = "";
      let currency = "";
      let confirmations = 0;
      let companyName = "New Company";
      const paymentEvents: string[] = [];
      const recordEvent = (event: string) => () =>
        Effect.sync(() => void paymentEvents.push(event));
      const invoiceMail: EmailMessage[] = [];
      const key = {
        id: accountingSnapshotKeyIdSchema.make("RENEWAL_TEST"),
        secret: crypto.randomUUID(),
      };
      const accounting = testAccountingStorage(
        suite.layer,
        Layer.succeed(AccountingSnapshotKeyService, {
          getActive: Effect.succeed(key),
          getById: () => Effect.succeed(key),
        })
      );
      const gateway = Layer.mock(NexiService, {
        listCustomerContracts: () =>
          Effect.succeed([{ contractId, contractType: "MIT_SCHEDULED" }]),
        createMerchantInitiatedPayment: ({
          orderId,
          contractId: chargedContract,
          amount: submittedAmount,
        }) =>
          Effect.suspend(() => {
            submitted.push(orderId);
            chargedContracts.push(chargedContract);
            amount = submittedAmount.amount;
            currency = submittedAmount.currency;
            return Effect.fail(
              new NetworkError({ message: "synthetic lost response" })
            );
          }),
        getOrder: ({ orderId }) =>
          Effect.suspend(() => {
            reads.push(orderId);
            if (settled)
              return Effect.succeed({
                orderId,
                reportedStatus: {
                  orderId,
                  capturedAmount: declined ? "0" : amount,
                },
                amount,
                currency,
                capturedAmount: declined ? "0" : amount,
                operations: [
                  {
                    orderId,
                    operationType: "AUTHORIZATION",
                    operationResult: declined ? "DECLINED" : "EXECUTED",
                    amount,
                    currency,
                  },
                ],
              });
            return Effect.fail(
              new NetworkError({ message: "synthetic unavailable" })
            );
          }),
      });
      renewalPreviewEnabled.mockReturnValue(true);
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(initial.epochMilliseconds);
            const { db, transaction } = yield* WorkspaceDatabase;
            // The tests share a database and move the clock on by years.
            yield* db
              .update(unlimitedRenewalAgreements)
              .set({ endedAt: initial, endReason: "customer" })
              .where(isNull(unlimitedRenewalAgreements.endedAt));
            const source = yield* recordPurchase(
              initial,
              1,
              "reserved-desk",
              true,
              undefined,
              scheduledCustomer
            );
            const accountId = source.buyerAccountId;
            yield* db
              .update(customerAccounts)
              .set({ dotyposCustomerId: scheduledCustomer })
              .where(eq(customerAccounts.id, accountId));
            yield* db.insert(authUser).values({
              id: accountId,
              email: testEmailAddress(`delivered+scheduled-renewal-${year}`),
              name: "Synthetic Buyer",
              emailVerified: true,
            });
            const attempt = yield* recordAttempt(source.id, "paid", initial);
            const snapshots = yield* AccountingDocumentSnapshots;
            const repository = yield* InvoiceRepository;
            const buyer = {
              kind: "business",
              legalName: "Original Company",
              companyId: "12345679",
              address: {
                line1: "Original Street 1",
                city: "Praha",
                postalCode: "18000",
                country: "CZ",
              },
            } as const;
            yield* transaction(
              snapshots.recordPassPurchase({
                paymentAttemptId: attempt,
                orderId: source.id,
                dotyposCustomerId: scheduledCustomer,
                locale: source.locale,
                amount: price,
                snapshot: {
                  orderId: source.id,
                  dotyposCustomerId: scheduledCustomer,
                  locale: source.locale,
                  supplier: workspaceAccountingSupplier,
                  buyer,
                  billing: { purpose: "business", invoice: "required", buyer },
                  delivery: { email: testEmailAddress("original-buyer") },
                  product: { kind: "unlimited", tier: "reserved-desk" },
                  serviceDate: source.validFrom,
                  quote: source.quote,
                },
              })
            );
            const disclosure = yield* readUnlimitedAutoRenewalDisclosure(
              source
            ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
            if (!disclosure) throw new Error("Missing disclosure");
            yield* transaction(
              recordUnlimitedRenewalAgreement({
                accountId,
                paymentAttemptId: attempt,
                disclosure,
                quoteFingerprint: "a".repeat(64),
                acceptedAt: initial,
                providerContractId: originalContractId,
              })
            );
            yield* createUnlimitedPassHolds(source);
            yield* db
              .update(orders)
              .set({
                paymentState: "paid",
                activePaymentAttemptId: attempt,
                paidAt: initial,
              })
              .where(eq(orders.id, source.id));
            yield* settlePassPurchase(source.id);
            yield* confirmUnlimitedPassDays(source);
            yield* settlePassPurchase(source.id, attempt);
            const cards = yield* Effect.provide(
              Effect.service(SavedCardContractRepository),
              SavedCardContractRepository.Default
            );
            const changeOrderId = NexiOrderIdSchema.make(`dhswap${year}`);
            yield* cards.createEnrollment({
              orderId: changeOrderId,
              customerAccountId: accountId,
              providerCustomerId: getSavedCardCustomerReference(accountId),
              providerContractId: contractId,
              replacement: {
                contractId: originalContractId,
                orderId: source.id,
              },
              securityTokenDigest: "a".repeat(64),
            });
            const change = yield* cards.findEnrollmentByOrderId(changeOrderId);
            if (!change) throw new Error("Missing replacement");
            expect(yield* cards.activateReplacement(change)).toBe(
              originalContractId
            );
            const now = Temporal.Instant.from(`${year}-01-31T23:00:00Z`);
            yield* TestClock.setTime(now.epochMilliseconds);
            const mail = Layer.mergeAll(
              Layer.mock(EmailConfigTag, {
                defaultFrom: { email: testEmailAddress("pass-sender") },
              }),
              Layer.mock(EmailServiceTag, {
                send: (message) =>
                  Effect.sync(() => {
                    if (message.tags?.[0] === "workspace-invoice-customer")
                      invoiceMail.push(message);
                    else if (
                      message.tags?.[0] !== "workspace-invoice-internal"
                    ) {
                      messageContent = message.html ?? "";
                      confirmations++;
                    }
                    return {
                      id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
                      status: "sent" as const,
                      provider: "fixture",
                      timestamp: new Date(now.epochMilliseconds),
                    };
                  }),
              })
            );
            const notices = runUnlimitedRenewalFailureNotices({
              now: declined ? now.add({ hours: 26 }) : now,
              limit: 10,
            }).pipe(Effect.provide(mail));
            const delivery = InvoiceEmailDeliveryService.Default.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  accounting,
                  mail,
                  InvoiceCancellationNotices.Default.pipe(
                    Layer.provide(Layer.merge(accounting, mail))
                  ),
                  InvoiceEmailDeliveryRepository.Default.pipe(
                    Layer.provide(suite.layer)
                  )
                )
              )
            );
            const handler = yield* makeEntryPackOrderPaymentHandler.pipe(
              Effect.provide(delivery)
            );
            const run = (at = now, salesOpen = true) =>
              runScheduledUnlimitedRenewals({
                now: at,
                limit: 10,
                salesOpen,
              }).pipe(
                Effect.provide(
                  Layer.mergeAll(
                    gateway,
                    accounting,
                    PublishedPaymentDocumentsLive,
                    Layer.mock(CustomerDotyposAdapter, {
                      readCustomerProfile: () =>
                        Effect.succeed({
                          firstName: "Synthetic",
                          lastName: "Buyer",
                          phone: null,
                          billing: {
                            kind: "business",
                            companyName,
                            companyId: "12345679",
                            addressLine1: "New Street 1",
                            city: "Praha",
                            country: "CZ",
                            zip: "18000",
                          },
                        }),
                    }),
                    Layer.succeed(
                      OrderPaymentHandlers,
                      OrderPaymentHandlers.make(
                        { "pass-purchase": handler },
                        () => Effect.succeed("pass-purchase")
                      )
                    ),
                    CustomerAccountSections.Default.pipe(
                      Layer.provide(
                        Layer.mergeAll(
                          CustomerAccountLinkRepository.Default.pipe(
                            Layer.provide(suite.layer)
                          ),
                          WorkspaceDatabaseAdvisoryLock.makeLayer(
                            suite.databasePool
                          ),
                          signedInAuthentication(accountId)
                        )
                      )
                    )
                  )
                )
              );
            yield* run();
            expect(submitted).toHaveLength(0);
            const remind = (daysBefore: number, open = true, renewal = now) =>
              runUnlimitedAutoRenewalReminders({
                now: renewal.subtract({ hours: 24 * daysBefore }),
                limit: 10,
              }).pipe(
                Effect.provide(
                  Layer.merge(
                    mail,
                    CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(open)
                  )
                )
              );
            expect((yield* remind(7, false)).sent).toBe(0);
            expect((yield* remind(8)).sent).toBe(0);
            expect((yield* remind(7)).sent).toBe(1);
            expect((yield* remind(7)).sent).toBe(0);
            expect(confirmations).toBe(1);
            confirmations = 0;
            yield* run(now, false);
            expect(submitted).toHaveLength(0);
            yield* run();
            if (loseHold) {
              expect(
                firstHold && provider.reservations.get(firstHold)?.status
              ).toBe("CANCELLED");
              expect(submitted).toHaveLength(0);
              expect(
                yield* db
                  .select({ id: paymentAttempts.id })
                  .from(paymentAttempts)
                  .innerJoin(
                    passPurchases,
                    eq(paymentAttempts.orderId, passPurchases.id)
                  )
                  .where(eq(passPurchases.renewsPassId, source.id))
              ).toHaveLength(0);
              expect(paymentEvents).toEqual([]);
              return;
            }
            yield* run(now.add({ hours: 1 }));
            expect(submitted).toHaveLength(1);
            expect(reads).toEqual([submitted[0], submitted[0]]);
            expect(chargedContracts).toEqual([contractId]);
            const [successor] = yield* db
              .select()
              .from(passPurchases)
              .where(eq(passPurchases.renewsPassId, source.id));
            if (!successor) throw new Error("Missing renewal order");
            const firstAttempt = (yield* readState(successor.id)).order
              ?.activePaymentAttemptId;
            if (!firstAttempt) throw new Error("Missing scheduled attempt");
            const firstSnapshot =
              yield* snapshots.findPassPurchase(firstAttempt);
            expect(firstSnapshot).toMatchObject({
              buyer: { legalName: "New Company" },
              serviceDate: source.validUntil,
              quote: { discounts: [] },
            });
            // The profile changes after the first charge starts, before Nexi confirms it.
            companyName = "Updated Company";
            const days = yield* readUnlimitedPassDays(successor.id);
            expect(days).toHaveLength(30);
            expect(days.every((day) => day.passDayTableId === tableId)).toBe(
              true
            );
            expect((yield* readState(successor.id)).order?.paymentState).toBe(
              "pending"
            );
            expect(paymentEvents).toEqual([]);
            expect((yield* notices).sent).toBe(0);
            settled = true;
            const later = now.add({ hours: declined ? 26 : 2 });
            yield* TestClock.setTime(later.epochMilliseconds);
            renewalPreviewEnabled.mockReturnValue(false);
            yield* run(later, false);
            expect((yield* readState(successor.id)).order?.paymentState).toBe(
              result
            );
            yield* run(later.add({ hours: 1 }), false);
            expect(paymentEvents).toEqual([declined ? "failed" : "completed"]);
            expect(submitted).toHaveLength(1);
            expect(reads).toHaveLength(3);
            expect((yield* notices).sent).toBe(declined ? 1 : 0);
            expect((yield* notices).sent).toBe(0);
            expect(confirmations).toBe(1);
            if (declined) {
              expect(messageContent).toContain("/en-US/passes/unlimited");
              expect(messageContent).not.toContain("?renew=");
              expect(invoiceMail).toHaveLength(0);
              expect(
                yield* db
                  .select({ id: invoices.id })
                  .from(invoices)
                  .where(eq(invoices.paymentAttemptId, firstAttempt))
              ).toHaveLength(0);
              expect(
                (yield* listUnlimitedAutoRenewals(accountId)).get(source.id)
                  ?.status
              ).toBe("cancelled");
              return;
            }
            expect(invoiceMail).toHaveLength(1);
            expect(
              (yield* listUnlimitedAutoRenewals(accountId)).get(successor.id)
            ).toMatchObject({
              status: "pending",
              nextRenewalOn: successor.validUntil,
            });
            const readInvoice = (paymentAttemptId: typeof attempt) =>
              Effect.gen(function* () {
                const rows = yield* db
                  .select({ id: invoices.id })
                  .from(invoices)
                  .where(eq(invoices.paymentAttemptId, paymentAttemptId));
                expect(rows).toHaveLength(1);
                if (!rows[0]) throw new Error("Missing invoice row");
                const invoice = yield* repository.findById(rows[0].id);
                if (!invoice) throw new Error("Missing renewal invoice");
                expect(
                  invoiceMail.filter(
                    (message) => message.metadata?.invoiceId === invoice.id
                  )
                ).toHaveLength(1);
                return invoice.document;
              });
            const firstInvoice = yield* readInvoice(firstAttempt);
            expect(firstInvoice).toMatchObject({
              orderId: successor.id,
              serviceDate: source.validUntil,
              buyer: { legalName: "New Company" },
            });
            renewalPreviewEnabled.mockReturnValue(true);
            const next = now.add({ hours: 30 * 24 });
            yield* TestClock.setTime(
              next.subtract({ hours: 7 * 24 }).epochMilliseconds
            );
            expect((yield* remind(7, true, next)).sent).toBe(1);
            yield* TestClock.setTime(next.epochMilliseconds);
            yield* run(next);
            yield* run(next.add({ hours: 1 }));
            expect(submitted).toHaveLength(2);
            const [second] = yield* db
              .select()
              .from(passPurchases)
              .where(eq(passPurchases.renewsPassId, successor.id));
            if (!second) throw new Error("Missing second renewal");
            const secondAttempt = (yield* readState(second.id)).order
              ?.activePaymentAttemptId;
            if (!secondAttempt) throw new Error("Missing second attempt");
            expect(
              yield* snapshots.findPassPurchase(secondAttempt)
            ).toMatchObject({
              buyer: { legalName: "Updated Company" },
              serviceDate: successor.validUntil,
            });
            expect(yield* readInvoice(secondAttempt)).toMatchObject({
              orderId: second.id,
              serviceDate: successor.validUntil,
              buyer: { legalName: "Updated Company" },
            });
            expect(yield* snapshots.findPassPurchase(firstAttempt)).toEqual(
              firstSnapshot
            );
            expect(yield* readInvoice(firstAttempt)).toEqual(firstInvoice);
            expect(invoiceMail).toHaveLength(2);
            for (const message of invoiceMail) {
              expect(message.to).toMatchObject({
                email: testEmailAddress(`delivered+scheduled-renewal-${year}`),
              });
              expect(message.attachments?.[0]?.contentType).toBe(
                "application/pdf"
              );
            }
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                servicesFor(loseHold ? racingProvider : provider.service, {
                  ...silentCheckoutAnalytics,
                  paymentStarted: recordEvent("started"),
                  paymentCompleted: recordEvent("completed"),
                  paymentFailed: recordEvent("failed"),
                  paymentAbandoned: recordEvent("abandoned"),
                }),
                accounting,
                TestClock.layer()
              )
            )
          )
        );
      } finally {
        renewalPreviewEnabled.mockReturnValue(false);
      }
    }
  );
}
