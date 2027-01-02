import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableSchema,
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
  NexiOperationIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { processMockPaymentWebhookRpc } from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import {
  getPublishedPaymentDocuments,
  publishedPaymentDocuments,
} from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { findOrderKind } from "@deskohub/workspace-backend/features/order/backend/order-kind";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { loadEntryPackStatus } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";
import { prepareEntryPackWithdrawal } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawal-contracts";
import { payPassCheckout } from "@deskohub/workspace-backend/features/passes/backend/pass-checkout";
import {
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
} from "@deskohub/workspace-backend/features/passes/backend/pass-confirmation-delivery";
import { reconcilePassPurchases } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { readPassEarlyPerformanceConsent } from "@deskohub/workspace-backend/features/passes/backend/pass-withdrawal-payment";
import { makeUnlimitedDraftProvider } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase.test-utils";
import { makeReferralInvitationCandidate } from "@deskohub/workspace-backend/features/referrals/referral-candidates.test-utils";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { AnalyticsEventMessage } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import { collectQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { CustomerPassPurchase } from "@deskohub/workspace-customer-api";
import { companyRegistrationIdSchema } from "@deskohub/workspace-domain/features/accounting/billing-identity.i18n";
import type { ReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { LegalEvidenceAcknowledgements } from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { getLastConsumerWithdrawalDate } from "@deskohub/workspace-domain/features/legal/early-performance";
import { eq } from "drizzle-orm";
import { ConfigProvider, Context, Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  orders,
  passPurchases,
  paymentAttempts,
  promotionCodes,
  referralCodes,
  vouchers,
} from "@/db/schema";
import { WorkspaceLockSections } from "@/db/workspace-locks";
import { env } from "@/env";
import {
  CurrentCustomerAccount,
  requireVerifiedIdentity,
} from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { accountingSnapshotKeyIdSchema } from "@/features/accounting/accounting-document-snapshot";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@/features/accounting/admin/manual-invoice-creation-requests.service";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceArchiveRepository } from "@/features/accounting/backend/invoice-archive.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { getInvoicePresentation } from "@/features/accounting/invoice-presentation";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { handleCheckoutPaymentReturn } from "@/features/checkout/backend/checkout/checkout-payment-return-route.server";
import { PaymentPageProviderStatus } from "@/features/checkout/backend/checkout/payment-page-provider-status";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { NexiWebhookService } from "@/features/checkout/backend/payment/nexi-webhook.service";
import { OrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentProvidersFromNexi } from "@/features/checkout/backend/payment/payment-providers";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@/features/checkout/backend/repositories/payment-attempt.repository";
import { WebhookEventRepository } from "@/features/checkout/backend/repositories/webhook-event.repository";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import {
  currentAccountResolving,
  customerApiRequest,
  makeCustomerApiTestServer,
} from "@/features/customer-api/customer-api.test-utils";
import { calculateDiscounts } from "@/features/discounts/calculator";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import { DiscountService } from "@/features/discounts/discount.service";
import { deriveOpaqueDiscountId } from "@/features/discounts/opaque-discount-id";
import type { DiscountCandidate } from "@/features/discounts/provider";
import { type Locale, locales, m } from "@/features/i18n";
import { supportsUnlimitedAutoRenewalTerms } from "@/features/legal/unlimited-auto-renewal-terms";
import { orderIdSchema } from "@/features/order";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { ingestDeliveryReport } from "@/shared/backend/email/delivery-reports";
import {
  resendEmailEvent,
  signedResendWebhookRequest,
  syntheticWebhookSecret,
} from "@/shared/backend/email/delivery-reports.test-utils";
import { ResendWebhookConfig } from "@/shared/backend/email/resend-webhook.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currencyCZK } from "@/shared/money/currencies";
import { fixtureReservationAuthorId as accountId } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  overlapNewLogins,
  waitForAdvisoryLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { atInstant } from "@/shared/testing/workspace-test-clock.test-utils";
import { applyPackAdjustment } from "../admin/apply-pass-adjustment";
import { unlimitedPassCoffeePrice, unlimitedPassDays } from "../pass-offer";
import { passPurchaseQuoteCodec } from "../pass-purchase-quote";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";
import {
  beginPurchase,
  type PayPassPurchaseInput,
  payPurchase,
  purchaseStatus,
  startPurchase,
} from "./customer-pass-purchase";
import { customerPassPurchaseLayers } from "./customer-pass-purchase-layers";
import { CustomerPasses } from "./customer-passes.service";
import {
  claimEntryPackGifts,
  queueEntryPackGiftResend,
  readEntryPackGiftState,
  resolveEntryPackGiftInvitation,
} from "./entry-pack-gift";
import { requestEntryPackGiftResend } from "./entry-pack-gift-resend";
import { readOwnedPassPurchaseOrderLocale } from "./entry-pack-order";
import {
  makeEntryPackOrderPaymentHandler,
  makePassPurchaseFulfillment,
} from "./entry-pack-order-payment-handler";
import {
  beginEntryPackPurchase,
  displayPassPurchasePrice,
  payForEntryPack,
  readEntryPackCheckoutPayment,
  readEntryPackPaymentRetry,
  repriceEntryPackPurchase,
} from "./entry-pack-purchase";
import { getPassPurchasePriceFingerprint } from "./entry-pack-quote";
import { loadEntryPackRedemption } from "./entry-pack-redemption";
import { settlePassPurchase } from "./entry-pack-settlement";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";
import {
  readPassCheckoutHandoff,
  readPassCheckoutHandoffForPage,
  sealPassCheckoutHandoff,
} from "./pass-checkout-handoff";

/** Each captured payment event's name and revenue, in capture order. */
const paymentEvents = (messages: readonly AnalyticsEventMessage[]) =>
  messages.map(({ event, properties }) => [event, properties.revenue]);

const entryPackDisclosure = {
  documents: listPaymentSubmitDocuments(
    getPublishedPaymentDocuments("en-US", false)
  ),
  earlyStartRequest: m.passEarlyStartConsent({}, { locale: "en-US" }),
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Entry pack purchase",
  () => {
    let database: WorkspacePostgresSuiteDatabase | null;
    const createBuyerDatabase = async () => {
      const db = await createWorkspacePostgresSuiteDatabase(
        "entry_pack_purchase"
      );
      await db?.pool.query(
        'insert into auth."user" (id, name, email, email_verified) values ($1, $2, $3, true)',
        [accountId, "", email]
      );
      return db;
    };
    beforeAll(async () => {
      database = await createBuyerDatabase();
    });
    afterAll(async () => {
      await database?.close();
    });

    const email = testEmailAddress("pass-buyer");
    const dotyposCustomerId = DotyposCustomerIdSchema.make("pass-buyer");
    const session = {
      accountId,
      email,
      deletionRequested: false,
      ...testSessionProfile,
    };
    const purchaseServices = Layer.mergeAll(
      Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.succeed(session),
        peek: Effect.succeed({
          kind: "linked",
          account: { accountId, dotyposCustomerId },
          session,
          autoLinked: false,
          reviewMarker: "absent",
        } as const),
      }),
      Layer.mock(CustomerAccountSections, {
        withActiveAccount: (_buyerId, operation) =>
          Effect.provideService(operation, HeldCustomerAccount, {
            accountId,
            email,
          }),
      }),
      Layer.mock(CustomerAccountContactService, {
        linkedContact: () =>
          Effect.succeed({
            accountId,
            dotyposCustomerId,
            email,
            name: "Fixture Buyer",
            phone: null,
          }),
      }),
      passCheckoutTestServices(Effect.succeed(true)),
      Layer.mock(DiscountService, {
        quote: (input) =>
          calculateDiscounts({ ...input, candidates: [] }).pipe(
            Effect.map(({ quote }) => quote)
          ),
      })
    );

    test("customer Continue retains the same draft and initializes the owner's website Pay", async () => {
      const db = requireTestDatabase(database);
      const orderId = orderIdSchema.make(crypto.randomUUID());
      const product = {
        kind: "entry-pack",
        tier: "open-space",
        size: 5,
      } as const;
      const services = Layer.merge(db.layer, purchaseServices);
      const request = { orderId, locale: "en-US", product } as const;
      const begin = beginPurchase(request).pipe(Effect.provide(services));
      const draft = await Effect.runPromise(begin);
      expect(await Effect.runPromise(begin)).toEqual(draft);
      expect(draft).toMatchObject({
        orderId,
        product,
        payPath: `/en-US/passes/entry-pack?order=${orderId}&step=pay`,
        statusPath: `/en-US/reservation/status/${orderId}`,
        disclosure: entryPackDisclosure,
      });
      expect(
        await Effect.runPromise(
          startPurchase(request).pipe(Effect.provide(services))
        )
      ).toEqual({
        status: "ready",
        orderId,
        checkoutPath: draft.payPath,
        statusPath: draft.statusPath,
      });
      const websitePay = await Effect.runPromise(
        readEntryPackCheckoutPayment(orderId).pipe(Effect.provide(services))
      );
      expect(websitePay).toMatchObject({ kind: "ready", product });
      expect(websitePay).not.toHaveProperty("priorPaymentAttemptId");
      if (websitePay.kind !== "ready")
        throw new Error("Expected a fresh draft");
      expect(getPassPurchasePriceFingerprint(websitePay.quote)).toBe(
        draft.price.fingerprint
      );

      const otherBuyer = Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.succeed({
          ...session,
          accountId: customerAccountIdSchema.make(crypto.randomUUID()),
        }),
      });
      await expect(
        Effect.runPromise(
          beginPurchase(request).pipe(
            Effect.provide(otherBuyer),
            Effect.provide(services)
          )
        )
      ).rejects.toMatchObject({ reason: "purchase-conflict" });
      await expect(
        Effect.runPromise(
          readEntryPackCheckoutPayment(orderId).pipe(
            Effect.provide(otherBuyer),
            Effect.provide(services)
          )
        )
      ).rejects.toMatchObject({ reason: "unavailable" });
      const profileRequired = Layer.mock(CurrentCustomerAccount, {
        requireActive: Effect.succeed(session),
        peek: Effect.succeed({
          kind: "unlinked",
          session,
          reviewMarker: "absent",
        }),
      });
      const detailsOrderId = orderIdSchema.make(crypto.randomUUID());
      const unavailable = await Effect.runPromise(
        startPurchase({ ...request, orderId: detailsOrderId }).pipe(
          Effect.provide(profileRequired),
          Effect.provide(Layer.merge(services, SealedStateKeys.Default))
        )
      );
      expect(unavailable.status).toBe("details_required");
      const details = new URL(
        unavailable.checkoutPath,
        "https://deskohub.test"
      );
      expect(details.pathname).toBe("/en-US/passes/entry-pack");
      expect(details.searchParams.get("step")).toBe("details");
      const handoff = details.searchParams.get("handoff");
      assert(handoff);
      expect(
        await Effect.runPromise(
          readPassCheckoutHandoff(handoff).pipe(
            Effect.provide(Layer.merge(services, SealedStateKeys.Default))
          )
        )
      ).toMatchObject({
        buyerAccountId: session.accountId,
        orderId: detailsOrderId,
        product,
      });
    });

    test("only the active buyer can resolve an Entry pack order's locale", async () => {
      const db = requireTestDatabase(database);
      const orderId = orderIdSchema.make(crypto.randomUUID());
      await Effect.runPromise(
        beginEntryPackPurchase({
          orderId,
          product: { kind: "entry-pack", tier: "open-space", size: 5 },
          locale: "en-US",
        }).pipe(Effect.provide(Layer.mergeAll(db.layer, purchaseServices)))
      );

      const localeFor = (viewer: typeof session | null, id = orderId) =>
        Effect.runPromise(
          readOwnedPassPurchaseOrderLocale(id, "entry-pack").pipe(
            Effect.provide(
              Layer.mergeAll(
                db.layer,
                Layer.mock(CurrentCustomerAccount, {
                  requireActive: requireVerifiedIdentity(viewer),
                })
              )
            )
          )
        );

      expect(await localeFor(session)).toBe("en-US");
      expect(
        await localeFor({
          ...session,
          accountId: customerAccountIdSchema.make(crypto.randomUUID()),
        })
      ).toBeUndefined();
      expect(
        await localeFor({ ...session, deletionRequested: true })
      ).toBeUndefined();
      expect(await localeFor(null)).toBeUndefined();
      expect(
        await localeFor(session, orderIdSchema.make(crypto.randomUUID()))
      ).toBeUndefined();
    });

    const integration = async (
      db: WorkspacePostgresSuiteDatabase,
      voucherValue: number,
      purchasedAt?: Temporal.Instant,
      billing?: ReservationBillingSelection,
      otherDiscount?: DiscountCandidate,
      holderEmail?: string,
      voucherLocale: Locale = "en-US"
    ) => {
      const code = canonicalPromotionCodeSchema.make(
        `V${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`
      );
      const [promotion] = await Effect.runPromise(
        db.db
          .insert(promotionCodes)
          .values({ kind: "voucher", code, enabled: true })
          .returning()
      );
      assert(promotion);
      const [voucher] = await Effect.runPromise(
        db.db
          .insert(vouchers)
          .values({
            promotionCodeId: promotion.id,
            issuedAmountValue: voucherValue,
            issuedAmountExponent: 2,
            issuedAmountCurrency: "CZK",
          })
          .returning()
      );
      assert(voucher);
      const amount = currencyCZK(voucherValue);
      let discountAvailable = true;
      let replacementProviderReference: string | undefined;
      let affirmedCode: typeof code | undefined;
      const candidate: DiscountCandidate = {
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace: "database-voucher",
            providerReference: voucher.id,
          }),
          label: m.checkoutVoucherLabel({}, { locale: voucherLocale }),
          adjustment: { kind: "fixed", amount },
        },
        provenance: {
          providerNamespace: "database-voucher",
          providerReference: voucher.id,
          details: { voucherId: voucher.id },
        },
        claim: {
          kind: "voucher",
          voucherId: voucher.id,
          availableAmount: amount,
          dotyposCustomerId,
        },
      };
      const analytics = recordCheckoutAnalytics();
      const mail: EmailMessage[] = [];
      const invitations: EmailMessage[] = [];
      const attemptedKeys: (string | undefined)[] = [];
      let failSend = false;
      let failInvitationSend = false;
      let failInternalInvoice = false;
      let stopBeforeDelivery = false;
      let afterAcceptedEmail = (_key: string) => Effect.void;
      let refuseInvoices = false;
      let beforeAdmission = Effect.void;
      let beforeProviderCreation = Effect.void;
      let beforeOrderLock = Effect.void;
      const rejectedConfirmations = new Set<string>();
      const inconclusiveProviderOrders = new Set<string>();
      let buyerName = "Fixture Buyer";
      const invoiceDeliveries = new Set<string>();
      const key = {
        id: accountingSnapshotKeyIdSchema.make("PASS_TEST"),
        secret: "synthetic pass accounting key for PostgreSQL",
      };
      const accounting = testAccountingStorage(
        db.layer,
        Layer.succeed(AccountingSnapshotKeyService, {
          getActive: Effect.succeed(key),
          getById: () => Effect.succeed(key),
        })
      );
      const deliveryAttempts: string[] = [];
      // Use the smallest supported lock permit budget. A nested account/order
      // acquisition exhausts it even when SQL queries have spare connections.
      const fulfillmentLockLayer = WorkspaceDatabaseAdvisoryLock.makeLayer({
        ...db.databasePool,
        maxConnections: 2,
      });
      const actualAccountSections = CustomerAccountSections.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            CustomerAccountLinkRepository.Default.pipe(Layer.provide(db.layer)),
            fulfillmentLockLayer,
            Layer.mock(CustomerAuthentication, {
              currentUser: Effect.succeed(session),
            })
          )
        )
      );
      const backgroundAccountSections = Layer.effect(
        CustomerAccountSections,
        Effect.map(CustomerAccountSections, (sections) => ({
          ...sections,
          withActiveAccount: (accountId, effect, options) =>
            Effect.suspend(() => {
              if (!options?.passPurchaseOrderId) return Effect.void;
              const beforeLock = beforeOrderLock;
              beforeOrderLock = Effect.void;
              return beforeLock;
            }).pipe(
              Effect.andThen(
                sections.withActiveAccount(accountId, effect, options)
              )
            ),
        }))
      ).pipe(Layer.provide(actualAccountSections));
      const emailLayer = Layer.merge(
        Layer.succeed(EmailConfigTag, {
          defaultFrom: { email: testEmailAddress("pass-sender") },
        }),
        Layer.mock(EmailServiceTag, {
          send: (message) =>
            Effect.suspend(() => {
              const key = message.idempotencyKey ?? "";
              if (key.startsWith("entry-pack-gift-invitation:")) {
                invitations.push(message);
                if (failInvitationSend) {
                  failInvitationSend = false;
                  return Effect.fail(
                    new EmailServiceError(
                      "Synthetic uncertain gift delivery.",
                      undefined,
                      undefined,
                      {
                        failureKind: "unknown-outcome",
                      }
                    )
                  );
                }
              } else if (key.startsWith("entry-pack-purchase:")) {
                attemptedKeys.push(key);
                if (failSend || rejectedConfirmations.has(key)) {
                  failSend = false;
                  return Effect.fail(
                    new EmailServiceError("Synthetic confirmation failure.")
                  );
                }
                mail.push(message);
              } else {
                deliveryAttempts.push(key);
                if (refuseInvoices)
                  return Effect.fail(
                    new EmailServiceError("Synthetic invoice email failure.")
                  );
                if (
                  key.startsWith("workspace-invoice-internal-") &&
                  failInternalInvoice
                ) {
                  failInternalInvoice = false;
                  return Effect.fail(
                    new EmailServiceError("Synthetic internal invoice failure.")
                  );
                }
                if (key.startsWith("workspace-invoice-customer-")) {
                  invoiceDeliveries.add(
                    key.slice("workspace-invoice-customer-".length)
                  );
                }
              }
              return Effect.as(afterAcceptedEmail(key), {
                id: EmailDeliveryIdSchema.make(crypto.randomUUID()),
                status: "sent" as const,
                provider: "fixture",
                timestamp: new Date(),
              });
            }),
        })
      );
      const invoiceDeliveryLedger = InvoiceEmailDeliveryRepository.Default.pipe(
        Layer.provide(db.layer)
      );
      const invoiceDelivery = InvoiceEmailDeliveryService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            accounting,
            emailLayer,
            invoiceDeliveryLedger,
            Layer.mock(InvoiceCancellationNotices, {
              ensureOwed: () => Effect.void,
            })
          )
        )
      );
      const handlerServices = Layer.mergeAll(
        db.layer,
        analytics.layer,
        accounting,
        invoiceDeliveryLedger,
        invoiceDelivery,
        emailLayer,
        backgroundAccountSections,
        fulfillmentLockLayer
      );
      const { layer } = await Effect.runPromise(
        Effect.gen(function* () {
          const handler = yield* makeEntryPackOrderPaymentHandler;
          return {
            layer: Layer.succeed(
              OrderPaymentHandlers,
              OrderPaymentHandlers.make(
                {
                  "pass-purchase": {
                    ...handler,
                    fulfill: (id) =>
                      Effect.suspend(() =>
                        stopBeforeDelivery ? Effect.void : handler.fulfill(id)
                      ),
                    scheduleFulfillment: (input) =>
                      Effect.suspend(() =>
                        stopBeforeDelivery
                          ? Effect.void
                          : handler.scheduleFulfillment(input)
                      ),
                  },
                },
                (orderId) =>
                  findOrderKind(orderId).pipe(Effect.provide(db.layer))
              )
            ),
          };
        }).pipe(Effect.provide(handlerServices))
      );
      const unlimitedServices = (provider: typeof DotyposService.Service) =>
        Layer.mergeAll(
          backgroundAccountSections,
          fulfillmentLockLayer,
          Layer.succeed(DotyposService, provider),
          WorkspaceReservationRepository.Default.pipe(Layer.provide(db.layer)),
          Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
            listLimitations: () => Effect.succeed([]),
          })
        );
      const providerOrders: string[] = [];
      const providerReturns: { resultUrl: string; cancelUrl: string }[] = [];
      const verifiedOrders: string[] = [];
      let captured = true;
      let priorClosureVerified = false;
      let abandoned = false;
      let failCreation = false;
      let heldOrder: string | undefined;
      let renewalOffered = false;
      const infrastructure = Layer.mergeAll(
        db.layer,
        purchaseServices,
        publishedPaymentDocuments(
          CoworkUnlimitedAutoRenewalReleaseGate.fromEvaluation(
            Effect.sync(() => renewalOffered)
          )
        ),
        layer,
        accounting,
        Layer.mock(CustomerAccountContactService, {
          linkedContact: () =>
            Effect.sync(() => ({
              accountId,
              dotyposCustomerId,
              email,
              name: buyerName,
              phone: null,
            })),
        }),
        Layer.mock(PaymentPageProviderStatus, {
          observe: () => Effect.succeed("no_activity"),
        }),
        LegalEvidenceEventRepository.Default.pipe(Layer.provide(db.layer)),
        PaymentAttemptRepository.Default.pipe(Layer.provide(db.layer)),
        WebhookEventRepository.Default.pipe(Layer.provide(db.layer)),
        Layer.mock(PaymentRefundService, {}),
        analytics.layer,
        Layer.mock(DiscountService, {
          applyDiscountCode: ({ baseQuote }) =>
            Effect.sync(() => {
              const application = baseQuote.discounts.find(
                ({ discount }) => discount.id === candidate.discount.id
              );
              assert(application);
              return {
                quote: baseQuote,
                application,
              };
            }),
          quote: (input) =>
            calculateDiscounts({
              ...input,
              candidates: otherDiscount
                ? [otherDiscount, candidate]
                : [candidate],
            }).pipe(
              Effect.map(({ quote }) => ({
                ...quote,
                submittedCodeDiscountId: candidate.discount.id,
              }))
            ),
          affirmDisplayedDiscounts: (input) =>
            calculateDiscounts({
              ...input,
              candidates: [
                ...(otherDiscount ? [otherDiscount] : []),
                ...(discountAvailable
                  ? [
                      {
                        ...candidate,
                        provenance: {
                          ...candidate.provenance,
                          providerReference:
                            replacementProviderReference ??
                            candidate.provenance.providerReference,
                        },
                      },
                    ]
                  : []),
              ],
            }).pipe(
              Effect.map(({ quote, applications }) => ({
                quote,
                commitment: makeDiscountCommitment({
                  product: input.product,
                  firstServiceDate: input.firstServiceDate,
                  applications,
                }),
              })),
              Effect.tap(() => {
                affirmedCode = input.submittedCode;
                return beforeAdmission;
              })
            ),
        }),
        PaymentProvidersFromNexi.pipe(
          Layer.provide(
            Layer.mock(NexiService, {
              createHostedPaymentPage: ({ orderId, resultUrl, cancelUrl }) =>
                Effect.gen(function* () {
                  yield* beforeProviderCreation;
                  providerOrders.push(orderId);
                  providerReturns.push({ resultUrl, cancelUrl });
                  if (failCreation) {
                    failCreation = false;
                    return yield* new NetworkError({
                      message: "Synthetic ambiguous Nexi creation",
                    });
                  }
                  return {
                    orderId,
                    hostedPage: "https://nexi.test/payment",
                    securityToken: "synthetic-session",
                  };
                }),
              getOrder: ({ orderId }) =>
                orderId === heldOrder
                  ? Effect.succeed({ orderId, operations: [] })
                  : Effect.fail(
                      new ExternalAPIError({
                        service: "Nexi",
                        operation: "Get order",
                        statusCode: 404,
                      })
                    ),
              verifyPaymentOutcome: (input) => {
                verifiedOrders.push(input.orderId);
                if (inconclusiveProviderOrders.has(input.orderId)) {
                  return Effect.fail(
                    new NetworkError({
                      message: "Synthetic inconclusive order",
                    })
                  );
                }
                const settledStatus = captured ? "success" : "failure";
                const settledOrderStatus = captured ? "EXECUTED" : "DECLINED";
                return Effect.succeed({
                  status: abandoned ? "pending" : settledStatus,
                  provider: {
                    orderId: input.orderId,
                    operationId: abandoned
                      ? undefined
                      : NexiOperationIdSchema.make("synthetic-operation"),
                    operationCount: abandoned ? 0 : 1,
                    operationsHoldNoMoney: abandoned,
                    amount: input.amount,
                    authorizedAmount: undefined,
                    capturedAmount:
                      captured && !abandoned ? input.amount : undefined,
                    currency: input.currency,
                    orderStatus: abandoned ? undefined : settledOrderStatus,
                    captureExecuted: captured && !abandoned,
                  },
                  mismatches: [],
                });
              },
            })
          )
        )
      );
      // The synthetic provider can model a closure proof. The production Nexi
      // adapter does not infer this guarantee from an unsuccessful verification.
      const retryVerification = Layer.effect(
        LatePaymentVerificationService,
        Effect.gen(function* () {
          const verification = yield* LatePaymentVerificationService;
          return LatePaymentVerificationService.of({
            startRecoveryIfSettled: (input) =>
              verification
                .startRecoveryIfSettled(input)
                .pipe(
                  Effect.map((result) =>
                    priorClosureVerified && result === "not_settled"
                      ? ("confirmed_unpaid" as const)
                      : result
                  )
                ),
          });
        })
      ).pipe(
        Layer.provide(
          LatePaymentVerificationService.Default.pipe(
            Layer.provide(infrastructure)
          )
        )
      );
      const services = Layer.merge(infrastructure, retryVerification);
      const orderId = orderIdSchema.make(crypto.randomUUID());
      const begin = beginEntryPackPurchase({
        orderId,
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
        locale: "en-US",
        submittedCode: code,
        ...(holderEmail && { holderEmail }),
      }).pipe(Effect.provide(services));
      const initialPurchase = await Effect.runPromise(
        purchasedAt ? begin.pipe(atInstant(purchasedAt)) : begin
      );
      const initialQuote = Schema.decodeSync(passPurchaseQuoteCodec)(
        initialPurchase.quote
      );
      const accept = {
        orderId,
        accepted: true,
        acceptedDocuments: entryPackDisclosure.documents,
        submittedCode: code,
      };
      const notify = async (
        payment: "failure" | "success",
        attempt = 0,
        eventId: string = crypto.randomUUID()
      ) => {
        captured = payment === "success";
        abandoned = false;
        await Effect.runPromise(
          Effect.flatMap(NexiWebhookService, (webhook) =>
            webhook.processNotification({
              eventId,
              securityToken: "synthetic-session",
              operation: {
                orderId: providerOrders[attempt],
                operationId: crypto.randomUUID(),
                operationType: "CAPTURE",
                operationResult: captured ? "EXECUTED" : "DECLINED",
                operationAmount: String(115_000 - voucherValue),
                operationCurrency: "CZK",
              },
            })
          ).pipe(
            Effect.provide(
              NexiWebhookService.Default.pipe(Layer.provide(services))
            )
          )
        );
      };
      return {
        orderId,
        /** Opens or closes the automatic renewal release. */
        offerRenewal: (offered: boolean) => {
          renewalOffered = offered;
        },
        initialPurchase,
        promotionCode: code,
        mail,
        invitations,
        attemptedKeys,
        invoiceDeliveries,
        deliveryAttempts,
        rejectInternalInvoice: () => {
          failInternalInvoice = true;
        },
        refuseInvoices: (refuse: boolean) => {
          refuseInvoices = refuse;
        },
        /** Staff resend the invoice; answers what its record says. */
        recordResend: async (invoiceId: string) => {
          const storage = Layer.mergeAll(
            ManualInvoiceCreationRequests.Default,
            InvoiceArchiveRepository.Default,
            InvoiceCancellationRepository.Default
          ).pipe(
            Layer.provide(
              Layer.succeed(AccountingSnapshotKeyService, {
                getActive: Effect.succeed(key),
                getById: () => Effect.succeed(key),
              })
            ),
            Layer.provide(accounting)
          );
          const administration = InvoiceAdministrationService.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                accounting,
                storage,
                invoiceDelivery,
                invoiceDeliveryLedger,
                Layer.mock(InvoiceCancellationService, {}),
                Layer.mock(DotyposService, {}),
                Layer.mock(ReservationAdministrationService, {})
              )
            )
          );
          const { record } = await Effect.runPromise(
            storedActionOf(
              "administration.resendInvoice",
              { accountId, email },
              Effect.flatMap(InvoiceAdministrationService, (invoices) =>
                invoices.retry(invoiceId)
              ).pipe(Effect.provide(administration))
            ).pipe(Effect.provide(db.layer))
          );
          return record;
        },
        rejectConfirmationFor: (id: string) => {
          rejectedConfirmations.add(`entry-pack-purchase:${id}`);
        },
        makeOrderInconclusive: (id: string) => {
          inconclusiveProviderOrders.add(id);
        },
        makeOrderConclusive: (id: string) => {
          inconclusiveProviderOrders.delete(id);
        },
        advanceDuringPay: () => {
          beforeAdmission = TestClock.adjust("2 seconds");
        },
        changeBuyerName: (name: string) => {
          buyerName = name;
        },
        abandonProviderOrder: () => {
          abandoned = true;
        },
        confirmProviderOrderEnded: () => {
          abandoned = false;
          captured = false;
          priorClosureVerified = true;
        },
        rejectNextCreation: () => {
          failCreation = true;
        },
        /** The provider made the latest order although its answer was lost. */
        holdLatestOrder: () => {
          heldOrder = providerOrders.at(-1);
        },
        reconcile: (now: Temporal.Instant, limit = 25) =>
          Effect.runPromise(
            reconcilePassPurchases({ now, limit }).pipe(
              Effect.provide(ProviderPaymentFinalizationService.Default),
              Effect.provide(services),
              atInstant(now)
            )
          ),
        readAccounting: (attemptId: string, invoiceId?: string) =>
          Effect.runPromise(
            Effect.gen(function* () {
              const snapshots = yield* AccountingDocumentSnapshots;
              const invoices = yield* InvoiceRepository;
              return {
                snapshot: yield* snapshots.findPassPurchase(
                  paymentAttemptIdSchema.make(attemptId)
                ),
                invoice: invoiceId ? yield* invoices.findById(invoiceId) : null,
              };
            }).pipe(Effect.provide(accounting))
          ),
        rejectNextEmail: () => {
          failSend = true;
        },
        /** The process that takes the payment stops once it is saved. */
        stopBeforeDelivery: () => {
          stopBeforeDelivery = true;
        },
        /** Runs once the mail server has an email, by its key. */
        afterAcceptedEmail: (run: typeof afterAcceptedEmail) => {
          afterAcceptedEmail = run;
        },
        /** One process delivering the order over connections of its own. */
        deliver: () =>
          Effect.runPromise(
            Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
              fulfill(orderId)
            ).pipe(Effect.provide(handlerServices), Effect.exit)
          ),
        rejectNextInvitation: () => {
          failInvitationSend = true;
        },
        beforePassPurchaseOrderLock: (change: Effect.Effect<void>) => {
          beforeOrderLock = change;
        },
        resendAsBuyer: (at: Temporal.Instant, signal: AbortSignal) =>
          Effect.runPromise(
            requestEntryPackGiftResend(orderId).pipe(
              Effect.provide(backgroundAccountSections),
              Effect.provide(
                Layer.mergeAll(
                  db.layer,
                  purchaseServices,
                  CoworkPassesReleaseGate.fromDecision(true)
                )
              ),
              atInstant(at)
            ),
            { signal }
          ),
        /** The bank reports an attempt as paid after it had ended unpaid. */
        recoverLatePayment: (
          id: string,
          provider: typeof DotyposService.Service
        ) =>
          Effect.runPromise(
            Effect.gen(function* () {
              const [attempt] = yield* db.db
                .select({ id: paymentAttempts.id })
                .from(paymentAttempts)
                .where(eq(paymentAttempts.orderId, orderIdSchema.make(id)));
              assert(attempt);
              const handler = yield* makeEntryPackOrderPaymentHandler;
              yield* handler.startRecovery({
                orderId: orderIdSchema.make(id),
                paymentAttemptId: attempt.id,
                providerOperationId: "late-bank-answer",
                verifiedPaidAt: Temporal.Now.instant(),
              });
            }).pipe(
              Effect.provide(
                Layer.mergeAll(handlerServices, unlimitedServices(provider))
              )
            )
          ),
        providerOrders,
        providerReturns,
        verifiedOrders,
        beforeProviderCreation: (before: Effect.Effect<void>) => {
          beforeProviderCreation = before;
        },
        customerApi: (
          viewer = session,
          statusAt?: Temporal.Instant,
          unlimitedProvider?: typeof DotyposService.Service
        ) => {
          const checkoutServices = unlimitedProvider
            ? Layer.merge(services, unlimitedServices(unlimitedProvider))
            : services;
          const withoutActor = Layer.effectContext(
            Layer.build(checkoutServices).pipe(
              Effect.map(Context.omit(CurrentCustomerAccount))
            )
          );
          return makeCustomerApiTestServer({
            session: viewer,
            reservations: {
              currentAccount: currentAccountResolving((active) =>
                unlimitedProvider && active.accountId === accountId
                  ? {
                      kind: "linked",
                      session: active,
                      account: { accountId, dotyposCustomerId },
                      autoLinked: false,
                      reviewMarker: "absent",
                    }
                  : {
                      kind: "profile-missing",
                      session: active,
                      reviewMarker: "absent",
                    }
              ),
            },
            passes: {
              release: CoworkPassesReleaseGate.fromDecision(true),
              database: db.layer,
              ...(statusAt && {
                passes: Layer.effect(
                  CustomerPasses,
                  Effect.map(CustomerPasses, (passes) => ({
                    ...passes,
                    purchaseStatus: (orderId) =>
                      passes.purchaseStatus(orderId).pipe(atInstant(statusAt)),
                  }))
                ).pipe(Layer.provide(CustomerPasses.Default)),
              }),
              purchases: {
                ...customerPassPurchaseLayers,
                begin: withoutActor,
                reprice: withoutActor,
                payment: withoutActor,
                status: ProviderPaymentFinalizationService.Default.pipe(
                  Layer.provideMerge(withoutActor)
                ),
              },
            },
          });
        },
        customerPay: (
          overrides: Partial<PayPassPurchaseInput> = {},
          viewer = session,
          enabled = true
        ) =>
          payPurchase({
            ...accept,
            productKind: "entry-pack",
            displayedPriceFingerprint:
              getPassPurchasePriceFingerprint(initialQuote),
            ...overrides,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(CurrentCustomerAccount, {
                  requireActive: Effect.succeed(viewer),
                }),
                passCheckoutTestServices(Effect.succeed(enabled))
              )
            ),
            Effect.provide(services)
          ),
        customerStatus: (viewer = session) =>
          purchaseStatus(orderId).pipe(
            Effect.provide(
              Layer.mock(CurrentCustomerAccount, {
                requireActive: Effect.succeed(viewer),
              })
            ),
            Effect.provide(ProviderPaymentFinalizationService.Default),
            Effect.provide(services)
          ),
        replayCustomerStart: () => {
          const input = {
            orderId,
            locale: "en-US",
            product: { kind: "entry-pack", tier: "open-space", size: 5 },
          } as const;
          return startPurchase(input).pipe(
            Effect.provide(Layer.merge(services, SealedStateKeys.Default))
          );
        },
        customerHandoff: () =>
          sealPassCheckoutHandoff({
            buyerAccountId: accountId,
            orderId,
            product: { kind: "entry-pack", tier: "open-space", size: 5 },
          }).pipe(Effect.provide(SealedStateKeys.Default)),
        reopenCustomerHandoff: (token: string) =>
          readPassCheckoutHandoffForPage(token, "entry-pack").pipe(
            Effect.map((draft) => draft?.statusPath),
            Effect.provide(Layer.merge(services, SealedStateKeys.Default))
          ),
        status: () =>
          Effect.runPromise(
            loadEntryPackStatus(orderId).pipe(
              Effect.provide(ProviderPaymentFinalizationService.Default),
              Effect.provide(services)
            )
          ),
        openRetry: (destination: string) => {
          const path = new URL(destination, "https://example.invalid");
          expect(path.pathname).toBe("/en-US/passes/entry-pack");
          expect(path.searchParams.get("step")).toBe("pay");
          const orderParam = path.searchParams.get("order");
          assert(orderParam);
          const retryOrderId = orderIdSchema.make(orderParam);
          expect(retryOrderId).toBe(orderId);
          return Effect.runPromise(
            readEntryPackPaymentRetry(retryOrderId).pipe(
              Effect.provide(services)
            )
          );
        },
        retryApproval: async () => {
          const status = await Effect.runPromise(
            loadEntryPackStatus(orderId).pipe(
              Effect.provide(ProviderPaymentFinalizationService.Default),
              Effect.provide(services)
            )
          );
          if (!("retryPath" in status && status.retryPath))
            throw new Error("Missing retry destination");
          const retry = await Effect.runPromise(
            readEntryPackPaymentRetry(orderId).pipe(Effect.provide(services))
          );
          if (retry.kind !== "retry") throw new Error("Missing retry approval");
          return { priorPaymentAttemptId: retry.priorPaymentAttemptId };
        },
        evidenceCount: async () =>
          (
            await db.pool.query(
              "select 1 from legal_evidence_events where order_id = $1",
              [orderId]
            )
          ).rowCount,
        alignTwoPaySubmissions: () => {
          const bothReady = Promise.withResolvers<void>();
          let arrived = 0;
          beforeAdmission = Effect.promise(async () => {
            if (++arrived === 2) bothReady.resolve();
            await bothReady.promise;
          });
        },
        analyticsMessages: analytics.messages,
        notify,
        readAffirmedCode: () => affirmedCode,
        initialQuote,
        initialFingerprint: getPassPurchasePriceFingerprint(initialQuote),
        reprice: (
          displayedPriceFingerprint: string,
          submittedCode?: typeof code
        ) =>
          Effect.runPromise(
            repriceEntryPackPurchase({
              orderId,
              displayedPriceFingerprint,
              ...(submittedCode && { submittedCode }),
            }).pipe(Effect.provide(services))
          ),
        removeDiscount: () => {
          discountAvailable = false;
        },
        reassignCode: () => {
          replacementProviderReference = crypto.randomUUID();
        },
        /** What the website's Pay page is answered. */
        payOnWebsite: () =>
          payPassCheckout(accept).pipe(
            Effect.provide(services),
            Effect.runPromise
          ),
        /** Pays under the buyer's real account lock, which `pay` stands in for. */
        payUnderAccountLock: () =>
          payForEntryPack(accept).pipe(
            Effect.provide(backgroundAccountSections),
            Effect.provide(services),
            Effect.runPromise
          ),
        pay: (
          at?: Temporal.Instant,
          options?: {
            billing?: ReservationBillingSelection;
            accepted?: boolean;
            priorPaymentAttemptId?: ReturnType<
              typeof paymentAttemptIdSchema.make
            >;
            displayedPriceFingerprint?: string;
            acceptedDocuments?: typeof accept.acceptedDocuments;
            submittedCode?: typeof code;
          },
          signal?: AbortSignal
        ) => {
          const pay = payForEntryPack({
            ...accept,
            ...(billing && { billing }),
            ...options,
          }).pipe(Effect.provide(services));
          return Effect.runPromise(at ? pay.pipe(atInstant(at)) : pay, {
            signal,
          });
        },
      };
    };

    test("waits for the referral graph before admitting an Entry pack card invitation", async () => {
      // The buyer must have no earlier payments from other purchase tests.
      const db = requireTestDatabase(await createBuyerDatabase());
      try {
        const [promotion] = await Effect.runPromise(
          db.db
            .insert(promotionCodes)
            .values({
              kind: "referral",
              code: canonicalPromotionCodeSchema.make("RFLPASSBUYER"),
              enabled: true,
            })
            .returning()
        );
        assert(promotion);
        const referral = {
          promotionCodeId: promotion.id,
          referrerDotyposCustomerId:
            DotyposCustomerIdSchema.make("pass-referrer"),
        };
        await Effect.runPromise(db.db.insert(referralCodes).values(referral));
        const payment = await integration(
          db,
          2_000,
          undefined,
          undefined,
          makeReferralInvitationCandidate({
            dotyposCustomerId,
            locale: "en-US",
            referral,
          })
        );
        const graph = await holdPostgresTransaction(
          db.pool,
          "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
          ["referral-attribution", "graph"]
        );
        const pending = payment.pay();
        try {
          await waitForAdvisoryLockWaiter(db.pool, [
            "referral-attribution",
            "graph",
          ]);
          expect(payment.providerOrders).toHaveLength(0);
        } finally {
          await graph.commit();
        }
        expect(await pending).toMatchObject({ status: "hosted" });
      } finally {
        await db.close();
      }
    });

    const requestedInvoice = {
      purpose: "personal",
      invoice: "requested",
      address: {
        line1: "Synthetic 8",
        city: "Praha",
        postalCode: "11000",
        country: "CZ",
      },
    } satisfies ReservationBillingSelection;

    test("saves current pricing before the first attempt and requires the buyer to see it", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      payment.removeDiscount();

      const refreshed = await payment.pay();
      expect(refreshed.status).toBe("pricing_changed");
      expect(payment.providerOrders).toHaveLength(0);
      if (refreshed.status !== "pricing_changed")
        throw new Error("Missing refreshed price");
      const stale = await payment.pay(undefined, {
        displayedPriceFingerprint: "0".repeat(64),
      });
      expect(stale).toEqual(refreshed);
      expect(payment.providerOrders).toHaveLength(0);

      expect(
        await payment.pay(undefined, {
          displayedPriceFingerprint: getPassPurchasePriceFingerprint(
            refreshed.quote
          ),
        })
      ).toMatchObject({ status: "hosted" });
      expect(payment.providerOrders).toHaveLength(1);
      await payment.notify("failure");
    });

    test("keeps showing a code it couldn't add when Pay updates the price", async () => {
      const { db } = requireTestDatabase(database);
      const payment = await integration(requireTestDatabase(database), 2_000);
      const unappliedDiscountCode = {
        code: canonicalPromotionCodeSchema.make("KEPT10"),
        reason: "not-checked",
      } as const;
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({
            quote: Schema.encodeSync(passPurchaseQuoteCodec)({
              ...payment.initialQuote,
              unappliedDiscountCode,
            }),
          })
          .where(eq(passPurchases.id, payment.orderId))
      );
      payment.removeDiscount();
      const refreshed = await payment.pay();
      if (refreshed.status !== "pricing_changed")
        throw new Error("Missing refreshed price");
      expect(displayPassPurchasePrice(refreshed.quote)).toMatchObject({
        unappliedDiscountCode,
      });
    });

    test("drops the applied-code label when only the customer discount survives repricing", async () => {
      const customerDiscount = {
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace: "dotypos-customer",
            providerReference: dotyposCustomerId,
          }),
          label: "Customer discount",
          adjustment: { kind: "fixed", amount: currencyCZK(1_000) },
        },
        provenance: {
          providerNamespace: "dotypos-customer",
          providerReference: dotyposCustomerId,
        },
      } satisfies DiscountCandidate;
      const payment = await integration(
        requireTestDatabase(database),
        2_000,
        undefined,
        undefined,
        customerDiscount
      );
      const code = payment.initialQuote.selection?.submittedCode;
      expect(code).toBeDefined();
      expect(displayPassPurchasePrice(payment.initialQuote)).toHaveProperty(
        "appliedDiscountCode",
        code
      );

      const { submittedCodeDiscountId, ...legacyQuote } = payment.initialQuote;
      expect(submittedCodeDiscountId).toBeDefined();
      const legacyStoredQuote = Schema.decodeSync(passPurchaseQuoteCodec)(
        Schema.encodeSync(passPurchaseQuoteCodec)(legacyQuote)
      );
      expect(legacyStoredQuote.selection?.submittedCode).toBe(code);
      expect(getPassPurchasePriceFingerprint(legacyStoredQuote)).toBe(
        payment.initialFingerprint
      );
      expect(displayPassPurchasePrice(legacyStoredQuote)).not.toHaveProperty(
        "appliedDiscountCode"
      );

      payment.removeDiscount();
      const refreshed = await payment.pay();
      if (refreshed.status !== "pricing_changed")
        throw new Error("Missing refreshed price");
      expect(refreshed.quote.selection?.submittedCode).toBe(code);
      expect(
        refreshed.quote.discounts.map(({ discount }) => discount.id)
      ).toEqual([customerDiscount.discount.id]);
      expect(refreshed.quote).not.toHaveProperty("submittedCodeDiscountId");
      expect(displayPassPurchasePrice(refreshed.quote)).not.toHaveProperty(
        "appliedDiscountCode"
      );
      expect(payment.providerOrders).toHaveLength(0);
      expect(
        await payment.pay(undefined, {
          displayedPriceFingerprint: payment.initialFingerprint,
        })
      ).toEqual(refreshed);
    });

    test("keeps the first attempt's pricing and billing after an ended payment", async () => {
      const payment = await integration(
        requireTestDatabase(database),
        2_000,
        undefined,
        requestedInvoice
      );
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      const approval = await payment.retryApproval();
      await expect(
        payment.pay(undefined, {
          ...approval,
          billing: { purpose: "personal", invoice: "none" },
        })
      ).rejects.toMatchObject({ reason: "billing-changed" });

      payment.removeDiscount();
      await expect(payment.pay(undefined, approval)).rejects.toMatchObject({
        reason: "payment-in-progress",
      });
      expect(payment.providerOrders).toHaveLength(1);
    });

    test("a same-price code change invalidates stale Remove and Pay, including hosted retries", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      const otherCode = canonicalPromotionCodeSchema.make("OTHER-CODE");
      const updated = await payment.reprice(
        payment.initialFingerprint,
        otherCode
      );
      expect(updated.status).toBe("ready");
      const fingerprint = getPassPurchasePriceFingerprint(updated.quote);
      expect(fingerprint).not.toBe(payment.initialFingerprint);
      const staleRemove = await payment.reprice(payment.initialFingerprint);
      expect(staleRemove).toEqual({
        status: "pricing_changed",
        quote: updated.quote,
      });

      const first = await payment.pay(undefined, {
        displayedPriceFingerprint: fingerprint,
      });
      expect(first).toMatchObject({ status: "hosted" });
      expect(payment.readAffirmedCode()).toBe(otherCode);
      const stale = await payment.pay(undefined, {
        displayedPriceFingerprint: payment.initialFingerprint,
      });
      expect(stale.status).toBe("pending");
      expect(stale).not.toHaveProperty("redirectUrl");
      expect(payment.providerOrders).toHaveLength(1);

      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      const approval = await payment.retryApproval();
      await expect(payment.reprice(fingerprint)).rejects.toMatchObject({
        reason: "payment-in-progress",
      });
      expect(
        await payment.pay(undefined, {
          displayedPriceFingerprint: fingerprint,
          submittedCode: canonicalPromotionCodeSchema.make("STALE-CODE"),
          ...approval,
        })
      ).toMatchObject({ status: "hosted" });
      expect(payment.readAffirmedCode()).toBe(otherCode);
      await payment.notify("failure", 1);
    });

    test("status resumes the original gift, verifies the prior charge and keeps billing while collecting fresh consent", async () => {
      const db = requireTestDatabase(database);
      const holderEmail = testEmailAddress("retry-gift-holder");
      const payment = await integration(
        db,
        2_000,
        undefined,
        requestedInvoice,
        undefined,
        holderEmail
      );
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      const [oldProviderOrder] = payment.providerOrders;
      assert(oldProviderOrder);
      payment.verifiedOrders.length = 0;
      const ended = await payment.status();
      expect(ended.status).toBe("failed");
      expect(payment.verifiedOrders).toEqual([oldProviderOrder]);
      expect("retryPath" in ended && ended.retryPath).toBeTruthy();
      if (!("retryPath" in ended && ended.retryPath))
        throw new Error("Missing retry destination");
      const continuation = await payment.openRetry(ended.retryPath);
      expect(continuation).toMatchObject({
        kind: "retry",
        billing: requestedInvoice,
        holderEmail,
      });
      expect(payment.verifiedOrders).toEqual([
        oldProviderOrder,
        oldProviderOrder,
      ]);
      if (continuation.kind !== "retry") throw new Error("Missing retry Pay");
      const approval = {
        priorPaymentAttemptId: continuation.priorPaymentAttemptId,
      };
      payment.changeBuyerName("Changed Fixture Name");
      await expect(
        payment.pay(undefined, { ...approval, acceptedDocuments: [] })
      ).rejects.toMatchObject({
        reason: "terms-changed",
        locale: "en-US",
      });
      expect(payment.providerOrders).toHaveLength(1);
      expect(await payment.pay(undefined, approval)).toMatchObject({
        status: "hosted",
      });
      const attempts = await db.pool.query<{ id: string }>(
        "select id from payment_attempts where order_id = $1 order by created_at",
        [payment.orderId]
      );
      expect(attempts.rows).toHaveLength(2);
      const [firstAttempt, secondAttempt] = attempts.rows;
      assert(firstAttempt && secondAttempt);
      const first = await payment.readAccounting(firstAttempt.id);
      const second = await payment.readAccounting(secondAttempt.id);
      expect(first.snapshot?.buyer).toBeDefined();
      expect(second.snapshot?.buyer).toEqual(first.snapshot?.buyer);
      expect(second.snapshot?.billing).toEqual(first.snapshot?.billing);
      expect(second.snapshot?.quote).toEqual(first.snapshot?.quote);
      expect(payment.verifiedOrders).toEqual(Array(4).fill(oldProviderOrder));

      await payment.notify("success");
      await payment.notify("success", 1);
      await payment.notify("success", 1);
      expect(await payment.status()).toMatchObject({
        status: "paid",
        gift: true,
      });
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      const issued = await db.pool.query(
        `select p.id from pass_purchases p join auth."user" u on u.id = p.holder_account_id
         where u.email = $1 and p.status = 'active'`,
        [holderEmail]
      );
      expect(issued.rows).toEqual([{ id: payment.orderId }]);
      expect(payment.providerOrders).toHaveLength(2);
    });

    test("an inconclusive terminal payment stays on private status and a late capture settles the original pack", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      await payment.pay();
      await payment.notify("failure");
      const checking = await payment.status();
      expect(checking).toMatchObject({ status: "checking" });
      expect(checking).not.toHaveProperty("retryPath");
      const replay = () => payment.pay();
      expect(await Promise.all([replay(), replay()])).toEqual([
        {
          status: "pending",
          statusUrl: `/en-US/reservation/status/${payment.orderId}`,
        },
        {
          status: "pending",
          statusUrl: `/en-US/reservation/status/${payment.orderId}`,
        },
      ]);
      expect(payment.providerOrders).toHaveLength(1);
      await payment.notify("success");
      expect(await payment.status()).toMatchObject({
        status: "paid",
        orderId: payment.orderId,
      });
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      expect(payment.providerOrders).toHaveLength(1);
    });

    test("an ended attempt cannot reserve a different promotion with the same code and price", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      const approval = await payment.retryApproval();
      payment.reassignCode();
      await expect(payment.pay(undefined, approval)).rejects.toMatchObject({
        reason: "payment-in-progress",
      });
      expect(payment.providerOrders).toHaveLength(1);
    });

    const approveMockWebhook = async (
      db: WorkspacePostgresSuiteDatabase,
      orderId: string,
      dotypos?: typeof DotyposService.Service
    ) => {
      const paymentId = `mock-${crypto.randomUUID()}`;
      const token = randomBytes(32).toString("hex");
      const {
        rows: [attempt],
      } = await db.pool.query<{ amount_value: number; currency: string }>(
        `update payment_attempts set provider = 'mock', provider_order_id = $1, security_token = $2
         where order_id = $3 returning amount_value, currency`,
        [paymentId, token, orderId]
      );
      assert(attempt);
      await db.pool.query(
        `insert into mock_payment_sessions
          (payment_id, capability_hash, amount_minor, currency, return_url, outcome, decided_at)
         values ($1, $2, $3, $4, 'https://checkout.example.test/return', 'approved', now())`,
        [
          paymentId,
          createHash("sha256").update(token).digest("hex"),
          attempt.amount_value,
          attempt.currency,
        ]
      );
      const published: QueuePublication[] = [];
      const notify = async (eventId: string) => {
        const { result } = await Effect.runPromise(
          processMockPaymentWebhookRpc({
            notification: { eventId, paymentId, token },
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                db.layer,
                WorkspaceDatabaseAdvisoryLock.makeLayer({
                  ...db.databasePool,
                  maxConnections: 2,
                }),
                dotypos ? Layer.succeed(DotyposService, dotypos) : Layer.empty,
                collectQueuePublications(published)
              )
            ),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                WORKSPACE_DEPLOYMENT_STAGE: "preview",
                WORKSPACE_PUBLIC_ORIGIN: "https://workspace-preview.vercel.app",
                RESERVATION_ACCESS_TOKEN_SECRET:
                  "synthetic-preview-reservation-access-secret",
                ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PASS_TEST:
                  "synthetic pass accounting key for PostgreSQL",
              })
            )
          )
        );
        expect(["accepted", "duplicate"]).toContain(result.result.status);
      };
      const read = async () => {
        const records = await Promise.all(
          [
            "select to_jsonb(o) as record from orders o where id = $1",
            "select to_jsonb(p) as record from pass_purchases p where id = $1",
            "select to_jsonb(a) - 'last_webhook_event_id' - 'updated_at' as record from payment_attempts a where order_id = $1",
            "select to_jsonb(i) as record from invoices i where payment_attempt_id in (select id from payment_attempts where order_id = $1)",
            "select to_jsonb(r) as record from workspace_reservations r where pass_id = $1 order by service_date",
          ].map((query) => db.pool.query(query, [orderId]))
        );
        return records.map(({ rows }) => rows);
      };
      const events = [crypto.randomUUID(), crypto.randomUUID()] as const;
      /** The same notification and a different one, twice each, all at once. */
      const notifyTogether = () =>
        Promise.all([...events, ...events].map((eventId) => notify(eventId)));
      await notifyTogether();
      expect((await read())[0]).toMatchObject([
        { record: { payment_state: "paid", fulfillment_state: "fulfilled" } },
      ]);
      expect(published).toEqual([]);
      return {
        /** Expects notifications that arrive again to change nothing. */
        expectRepeatsIgnored: async () => {
          const before = await read();
          await notifyTogether();
          expect(await read()).toEqual(before);
          expect(published).toEqual([]);
        },
      };
    };

    test("settles an approved entry pack through mock webhook RPC in preview without Dotypos", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      const settled = await approveMockWebhook(db, payment.orderId);
      await settled.expectRepeatsIgnored();
    });

    test("sends one confirmation and one invoice when notifications repeat, overlap and arrive late", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000, undefined, requestedInvoice);
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      const eventId = crypto.randomUUID();
      await Promise.all([
        payment.notify("success", 0, eventId),
        payment.notify("success"),
        payment.notify("success", 0, eventId),
      ]);
      const deliveries = [...payment.deliveryAttempts];
      expect(payment.mail).toHaveLength(1);
      expect(payment.invoiceDeliveries.size).toBe(1);

      await payment.notify("failure");
      await payment.notify("success", 0, eventId);
      await payment.notify("success");
      expect(payment.attemptedKeys).toHaveLength(1);
      expect(payment.deliveryAttempts).toEqual(deliveries);
      const { rows } = await db.pool.query(
        `select o.payment_state, a.state, a.refund_state,
          (select count(*)::int from invoices i where i.payment_attempt_id = a.id) as invoices
         from orders o join payment_attempts a on a.order_id = o.id where o.id = $1`,
        [payment.orderId]
      );
      expect(rows).toEqual([
        {
          payment_state: "paid",
          state: "paid",
          refund_state: "not_required",
          invoices: 1,
        },
      ]);
    });

    test("reconciliation settles a paid purchase within minutes when Nexi didn't answer the notification's lookup", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      const now = Temporal.Now.instant();
      await payment.pay(now);
      const [providerOrder] = payment.providerOrders;
      assert(providerOrder);
      payment.makeOrderInconclusive(providerOrder);
      await expect(payment.notify("success")).rejects.toThrow();
      payment.makeOrderConclusive(providerOrder);

      expect(await payment.reconcile(now.add({ minutes: 1 }))).toMatchObject({
        paymentsChecked: 0,
      });
      expect(await payment.reconcile(now.add({ minutes: 6 }))).toMatchObject({
        paymentsChecked: 1,
      });

      const { rows } = await db.pool.query(
        "select payment_state from orders where id = $1",
        [payment.orderId]
      );
      expect(rows).toEqual([{ payment_state: "paid" }]);
      expect(payment.mail).toHaveLength(1);
      await payment.reconcile(now.add({ minutes: 12 }));
      expect(payment.mail).toHaveLength(1);
    });

    test("reconciliation settles a second card try after a declined first one when Nexi didn't answer the notification's lookup", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      const now = Temporal.Now.instant();
      await payment.pay(now);
      const [providerOrder] = payment.providerOrders;
      assert(providerOrder);
      await payment.notify("failure");
      payment.makeOrderInconclusive(providerOrder);
      await expect(payment.notify("success")).rejects.toThrow();
      const read = () =>
        db.pool
          .query(
            `select o.payment_state, p.status, v.state as claim
             from orders o join pass_purchases p on p.id = o.id
             join payment_attempts a on a.order_id = o.id
             join voucher_redemptions v on v.payment_attempt_id = a.id
             where o.id = $1`,
            [payment.orderId]
          )
          .then(({ rows }) => rows);
      await payment.reconcile(now.add({ minutes: 6 }));
      expect(await read()).toEqual([
        { payment_state: "failed", status: "void", claim: "released" },
      ]);

      payment.makeOrderConclusive(providerOrder);
      await payment.reconcile(now.add({ minutes: 12 }));
      expect(await read()).toEqual([
        { payment_state: "paid", status: "active", claim: "redeemed" },
      ]);
      await payment.reconcile(now.add({ minutes: 18 }));
      expect(payment.mail).toHaveLength(1);
    });

    test("reconciliation rotates past an inconclusive Nexi order at batch size one", async () => {
      const db = requireTestDatabase(database);
      const first = await integration(db, 2_000);
      const next = await integration(db, 2_000);
      const now = Temporal.Now.instant();
      await first.pay(now);
      await next.pay(now.add({ seconds: 1 }));
      const [firstProviderOrder] = first.providerOrders;
      assert(firstProviderOrder);
      next.makeOrderInconclusive(firstProviderOrder);
      next.abandonProviderOrder();
      const read = (orderId: string) =>
        db.pool
          .query(
            `select a.state, v.state as claim from payment_attempts a
         join voucher_redemptions v on v.payment_attempt_id = a.id where a.order_id = $1`,
            [orderId]
          )
          .then(({ rows }) => rows);
      const afterCutoff = now.add({ minutes: 31 });
      expect(await next.reconcile(afterCutoff, 1)).toMatchObject({
        paymentsChecked: 1,
      });
      expect(await read(next.orderId)).toEqual([
        { state: "pending", claim: "reserved" },
      ]);
      expect(
        await next.reconcile(afterCutoff.add({ minutes: 10 }), 1)
      ).toMatchObject({ paymentsChecked: 1 });
      expect(await read(first.orderId)).toEqual([
        { state: "pending", claim: "reserved" },
      ]);
      expect(await read(next.orderId)).toEqual([
        { state: "expired", claim: "released" },
      ]);
      first.abandonProviderOrder();
      await first.reconcile(afterCutoff.add({ minutes: 20 }), 1);
      expect(await read(first.orderId)).toEqual([
        { state: "expired", claim: "released" },
      ]);
    });

    test("reconciliation rotates past a failing confirmation at batch size one", async () => {
      const db = requireTestDatabase(database);
      const first = await integration(db, 115_000);
      const next = await integration(db, 115_000);
      const now = Temporal.Now.instant();
      first.rejectNextEmail();
      next.rejectNextEmail();
      await first.pay(now);
      await next.pay(now.add({ seconds: 1 }));
      next.rejectConfirmationFor(first.orderId);
      const read = (orderId: string) =>
        db.pool
          .query(
            "select payment_state, fulfillment_state from orders where id = $1",
            [orderId]
          )
          .then(({ rows }) => rows);
      const firstRetry = now.add({ minutes: 10 });
      expect(await next.reconcile(firstRetry, 1)).toMatchObject({
        fulfillmentRetried: 1,
      });
      expect(await read(next.orderId)).toEqual([
        { payment_state: "paid", fulfillment_state: "not_started" },
      ]);
      expect(
        await next.reconcile(firstRetry.add({ minutes: 10 }), 1)
      ).toMatchObject({ fulfillmentRetried: 1 });
      expect(await read(first.orderId)).toEqual([
        { payment_state: "paid", fulfillment_state: "not_started" },
      ]);
      expect(await read(next.orderId)).toEqual([
        { payment_state: "paid", fulfillment_state: "fulfilled" },
      ]);
      expect(next.mail).toHaveLength(1);
      await first.reconcile(firstRetry.add({ minutes: 20 }), 1);
      expect(await read(first.orderId)).toEqual([
        { payment_state: "paid", fulfillment_state: "fulfilled" },
      ]);
    });

    test("only the Pay screen for the current ended attempt can admit and record consent", async () => {
      const payment = await integration(
        requireTestDatabase(database),
        2_000,
        undefined,
        requestedInvoice
      );
      const pending = {
        status: "pending",
        statusUrl: `/en-US/reservation/status/${payment.orderId}`,
      };

      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      expect(await payment.pay()).toEqual(pending);
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      expect(await payment.pay()).toEqual(pending);
      expect(await payment.evidenceCount()).toBe(2);
      expect(payment.providerOrders).toHaveLength(1);

      const firstRetry = await payment.retryApproval();
      payment.alignTwoPaySubmissions();
      const raced = await Promise.all([
        payment.pay(undefined, firstRetry),
        payment.pay(undefined, firstRetry),
      ]);
      expect(raced.map(({ status }) => status).sort()).toEqual([
        "hosted",
        "pending",
      ]);
      expect(payment.providerOrders).toHaveLength(2);
      expect(await payment.evidenceCount()).toBe(4);

      await payment.notify("failure", 1);
      payment.confirmProviderOrderEnded();
      expect(await payment.pay(undefined, firstRetry)).toEqual(pending);
      expect(await payment.pay()).toEqual(pending);
      expect(await payment.evidenceCount()).toBe(4);
      expect(payment.providerOrders).toHaveLength(2);

      const secondRetry = await payment.retryApproval();
      expect(secondRetry).not.toEqual(firstRetry);
      expect(await payment.pay(undefined, secondRetry)).toMatchObject({
        status: "hosted",
      });
      expect(await payment.evidenceCount()).toBe(6);
      expect(payment.providerOrders).toHaveLength(3);
      await payment.notify("failure", 2);
    });

    test("the customer API starts an owned purchase and requires consent before the native payment handoff", async () => {
      const purchase = await integration(requireTestDatabase(database), 20_000);
      const api = purchase.customerApi();
      const orderId = purchase.orderId;
      const started = await api.handle(
        customerApiRequest({
          method: "POST",
          path: "/passes/purchases",
          body: {
            orderId,
            locale: "en-US",
            product: { kind: "entry-pack", tier: "open-space", size: 5 },
          },
        })
      );
      expect(started.status).toBe(200);
      const details = await started.json();
      expect(details).toMatchObject({
        orderId,
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
        payPath: `/en-US/passes/entry-pack?order=${orderId}&step=pay`,
        price: { fingerprint: purchase.initialFingerprint },
      });
      const path = `/passes/purchases/${orderId}`;
      const status = await api.handle(
        customerApiRequest({ method: "GET", path })
      );
      expect(await status.json()).toMatchObject({
        orderId,
        status: "not_started",
        productKind: "entry-pack",
        resumePath: details.payPath,
      });
      const otherBuyer = purchase.customerApi({
        ...session,
        accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      });
      const hidden = await otherBuyer.handle(
        customerApiRequest({ method: "GET", path })
      );
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ _tag: "CustomerPassNotFound" });

      const reprice = (fingerprint: string, submittedCode?: string) =>
        api.handle(
          customerApiRequest({
            method: "PATCH",
            path: `${path}/price`,
            body: {
              productKind: "entry-pack",
              displayedPriceFingerprint: fingerprint,
              ...(submittedCode && { submittedCode }),
            },
          })
        );
      const rejectedCode = await reprice(
        purchase.initialFingerprint,
        "? invalid ?"
      );
      expect(await rejectedCode.json()).toEqual({ status: "code_unavailable" });
      const removed = await reprice(purchase.initialFingerprint);
      const removedBody = await removed.json();
      expect(removedBody).toMatchObject({
        status: "ready",
      });
      expect(removedBody.price.appliedDiscountCode).toBeUndefined();
      expect(removedBody.price.fingerprint).not.toBe(
        purchase.initialFingerprint
      );
      const reapplied = await reprice(
        removedBody.price.fingerprint,
        purchase.promotionCode
      );
      expect(await reapplied.json()).toMatchObject({
        status: "ready",
        price: { fingerprint: purchase.initialFingerprint },
      });

      const submit = (accepted: boolean) =>
        api.handle(
          customerApiRequest({
            method: "POST",
            path: `${path}/payment`,
            body: {
              productKind: "entry-pack",
              accepted,
              acceptedDocuments: details.disclosure.documents.map(
                ({ key, hash }: { key: string; hash: string }) => ({
                  key,
                  hash,
                })
              ),
              displayedPriceFingerprint: purchase.initialFingerprint,
              returnTarget: "native-app",
            },
          })
        );
      const missingConsent = await submit(false);
      expect(missingConsent.status).toBe(409);
      expect(await missingConsent.json()).toMatchObject({
        reason: "consent-required",
      });
      expect(purchase.providerOrders).toHaveLength(0);
      const paid = await submit(true);
      expect(paid.status).toBe(200);
      expect(await paid.json()).toEqual({
        status: "hosted",
        statusUrl: `deskohub://passes/purchases/${orderId}?after=payment`,
        redirectUrl: "https://nexi.test/payment",
      });
      expect(purchase.providerOrders).toHaveLength(1);
      purchase.abandonProviderOrder();
      const pending = await api.handle(
        customerApiRequest({ method: "GET", path })
      );
      expect(await pending.json()).toMatchObject({
        status: "pending",
        paymentUrl: "https://nexi.test/payment",
      });
      const privatePage = await otherBuyer.handle(
        customerApiRequest({ method: "GET", path })
      );
      expect(await privatePage.json()).toEqual({
        _tag: "CustomerPassNotFound",
      });
    });

    test.each(
      locales.flatMap((locale) =>
        (["entry-pack", "unlimited"] as const).map((kind) => ({ locale, kind }))
      )
    )(
      "with automatic renewal offered, the customer API's $locale $kind disclosure is the one its payment accepts",
      async ({ locale, kind }) => {
        // The fake Dotypos numbers its reservations from the start again.
        const db = requireTestDatabase(await createBuyerDatabase());
        try {
          const checkout = await integration(
            db,
            2_000,
            undefined,
            undefined,
            undefined,
            undefined,
            locale
          );
          const dotypos = makeInMemoryDotypos({
            tables: [
              Schema.decodeUnknownSync(DotyposTableSchema)({
                id: "42",
                _cloudId: "1",
                display: true,
                enabled: true,
                name: "Synthetic reserved desk",
                seats: "1",
                tags: ["cowork:reserved-desk", "cowork:open-space"],
              }),
            ],
          });
          const api = checkout.customerApi(session, undefined, dotypos.service);
          checkout.offerRenewal(true);
          const orderId = crypto.randomUUID();
          const startDate = getCurrentWorkspaceDate()
            .add({ days: 15 })
            .toString();
          const begun = await api.handle(
            customerApiRequest({
              method: "POST",
              path: "/passes/purchases",
              body: {
                orderId,
                locale,
                product:
                  kind === "entry-pack"
                    ? { kind, tier: "open-space", size: 5 }
                    : { kind, selection: { tier: "reserved-desk", startDate } },
              },
            })
          );
          const begunBody = await begun.json();
          expect(begun.status).toBe(200);
          const { disclosure, price } =
            Schema.decodeUnknownSync(CustomerPassPurchase)(begunBody);
          const pay = async (shown: typeof disclosure) => {
            const response = await api.handle(
              customerApiRequest({
                method: "POST",
                path: `/passes/purchases/${orderId}/payment`,
                body: {
                  productKind: kind,
                  accepted: true,
                  acceptedDocuments: shown.documents.map(({ key, hash }) => ({
                    key,
                    hash,
                  })),
                  ...(kind === "unlimited" && {
                    unlimitedEarlyStartAccepted: Boolean(
                      shown.earlyStartRequest
                    ),
                  }),
                  displayedPriceFingerprint: price.fingerprint,
                  returnTarget: "native-app",
                },
              })
            );
            return response.json();
          };

          if (supportsUnlimitedAutoRenewalTerms(locale)) {
            // The terms without renewal replace the ones this buyer read.
            checkout.offerRenewal(false);
            const changed = await pay(disclosure);
            expect(changed).toMatchObject({ status: "terms_changed" });
            expect(changed.disclosure.documents).not.toEqual(
              disclosure.documents
            );
            expect(checkout.providerOrders).toHaveLength(0);
            checkout.offerRenewal(true);
          }

          expect(await pay(disclosure)).toMatchObject({ status: "hosted" });
          expect(checkout.providerOrders).toHaveLength(1);
          const evidence = await db.pool.query(
            "select document_hash from legal_evidence_events where order_id = $1",
            [orderId]
          );
          expect(
            evidence.rows.map(({ document_hash }) => document_hash).sort()
          ).toEqual(disclosure.documents.map(({ hash }) => hash).sort());
        } finally {
          await db.close();
        }
      }
    );

    // Remove with the second flag that `prepareEntryPackPaymentConsent` stores.
    test.each([
      { kind: "entry-pack", timing: "immediately", requested: true },
      {
        kind: "unlimited",
        timing: "within the withdrawal period",
        requested: true,
      },
      {
        kind: "unlimited",
        timing: "after the withdrawal period",
        requested: false,
      },
    ] as const)(
      "the previous release reads the early start answer of a new $kind purchase starting $timing",
      async ({ kind, requested }) => {
        // The synthetic Dotypos numbers its bookings from the start again.
        const db = requireTestDatabase(await createBuyerDatabase());
        try {
          const checkout = await integration(db, 2_000);
          const api = checkout.customerApi(
            session,
            undefined,
            makeUnlimitedDraftProvider().service
          );
          const orderId = orderIdSchema.make(crypto.randomUUID());
          const today = getCurrentWorkspaceDate();
          const startDate = (
            requested
              ? today.add({ days: 2 })
              : getLastConsumerWithdrawalDate(today).add({ days: 1 })
          ).toString();
          const begun = await api.handle(
            customerApiRequest({
              method: "POST",
              path: "/passes/purchases",
              body: {
                orderId,
                locale: "en-US",
                product:
                  kind === "entry-pack"
                    ? { kind, tier: "open-space", size: 5 }
                    : { kind, selection: { tier: "reserved-desk", startDate } },
              },
            })
          );
          const { disclosure, price } = Schema.decodeUnknownSync(
            CustomerPassPurchase
          )(await begun.json());
          expect(Boolean(disclosure.earlyStartRequest)).toBe(requested);
          const paid = await api.handle(
            customerApiRequest({
              method: "POST",
              path: `/passes/purchases/${orderId}/payment`,
              body: {
                productKind: kind,
                accepted: true,
                acceptedDocuments: disclosure.documents.map(
                  ({ key, hash }) => ({ key, hash })
                ),
                ...(kind === "unlimited" && {
                  unlimitedEarlyStartAccepted: requested,
                }),
                displayedPriceFingerprint: price.fingerprint,
                returnTarget: "native-app",
              },
            })
          );
          expect(await paid.json()).toMatchObject({ status: "hosted" });

          const { rows } = await db.pool.query<{
            acknowledgements: LegalEvidenceAcknowledgements;
          }>(
            "select acknowledgements from legal_evidence_events where order_id = $1 and document_key = 'termsAndConditions'",
            [orderId]
          );
          expect(rows).toHaveLength(1);
          // Copied from the release that needed both flags.
          const readByPreviousRelease = (
            product: "entry-pack" | "unlimited",
            acknowledgements: LegalEvidenceAcknowledgements | undefined
          ) =>
            acknowledgements?.earlyPerformanceConsent === true &&
            (product === "entry-pack"
              ? acknowledgements.entryPackEarlyStartRequested === true
              : acknowledgements.unlimitedPassEarlyStartRequested === true);
          expect(readByPreviousRelease(kind, rows[0]?.acknowledgements)).toBe(
            requested
          );
          expect(
            await Effect.runPromise(
              readPassEarlyPerformanceConsent(db.db, orderId)
            )
          ).toBe(requested);
        } finally {
          await db.close();
        }
      }
    );

    test("Unlimited replacement reopens the buyer's payment when Pay wins the race", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      const dotypos = makeInMemoryDotypos({
        tables: [
          Schema.decodeUnknownSync(DotyposTableSchema)({
            id: "42",
            _cloudId: "1",
            display: true,
            enabled: true,
            name: "Synthetic reserved desk",
            seats: "1",
            tags: ["cowork:reserved-desk", "cowork:open-space"],
          }),
        ],
      });
      const api = payment.customerApi(session, undefined, dotypos.service);
      const startDate = getCurrentWorkspaceDate().add({ days: 15 });
      const input = (offset: number) => ({
        orderId: crypto.randomUUID(),
        locale: "en-US",
        product: {
          kind: "unlimited",
          selection: {
            tier: "reserved-desk",
            startDate: startDate.add({ days: offset }).toString(),
          },
        },
      });
      const begin = (
        body: ReturnType<typeof input> & {
          expectedBuyerAccountId?: string;
          supersedeOrderId?: string;
          holderEmail?: string;
        }
      ) =>
        customerApiRequest({ method: "POST", path: "/passes/purchases", body });
      const parsePurchase = async (response: Response) => {
        const body = await response.json();
        expect(response.status).toBe(200);
        return Schema.decodeUnknownSync(CustomerPassPurchase)(body);
      };
      const withCoffee = {
        ...input(0),
        product: {
          kind: "unlimited",
          selection: {
            tier: "open-space",
            startDate: startDate.toString(),
            coffee: true,
          },
        },
      };
      const mismatchedBuyer = await api.handle(
        begin({
          ...withCoffee,
          expectedBuyerAccountId: crypto.randomUUID(),
        })
      );
      expect(mismatchedBuyer.status).toBe(409);
      expect(await mismatchedBuyer.json()).toEqual({
        _tag: "CustomerPassPurchaseRefused",
        reason: "purchase-conflict",
      });
      expect(dotypos.reservations.size).toBe(0);
      const blockedOrder = await db.pool.query(
        "select id from orders where id = $1",
        [withCoffee.orderId]
      );
      expect(blockedOrder.rows).toEqual([]);
      const first = await parsePurchase(
        await api.handle(
          begin({
            ...withCoffee,
            expectedBuyerAccountId: accountId,
          })
        )
      );
      expect(first.price.coffeePrice).toEqual(unlimitedPassCoffeePrice);
      const replacement = { ...input(1), supersedeOrderId: first.orderId };
      const draft = await parsePurchase(await api.handle(begin(replacement)));
      expect(draft.price.coffeePrice).toBeUndefined();
      expect(await parsePurchase(await api.handle(begin(replacement)))).toEqual(
        draft
      );
      const holdsBeforePay = [...dotypos.reservations.values()];
      expect(
        holdsBeforePay.filter(({ status }) => status === "CANCELLED")
      ).toHaveLength(unlimitedPassDays);
      expect(
        holdsBeforePay.filter(({ status }) => status === "NEW")
      ).toHaveLength(unlimitedPassDays);

      const editSameId = await api.handle(
        begin({ ...input(2), orderId: draft.orderId })
      );
      expect(editSameId.status).toBe(409);
      expect(await editSameId.json()).toEqual({
        _tag: "CustomerPassPurchaseRefused",
        reason: "purchase-conflict",
      });

      // Keep the next window disjoint so capacity/overlap cannot mask an extra order.
      const later = { ...input(40), supersedeOrderId: draft.orderId };
      const giftReplacement = {
        ...later,
        holderEmail: testEmailAddress("replacement-gift"),
      };
      const incompleteGift = await api.handle(begin(giftReplacement));
      expect(incompleteGift.status).toBe(409);
      expect(await incompleteGift.json()).toEqual({
        _tag: "CustomerPassPurchaseRefused",
        reason: "holder-unavailable",
      });
      const otherAccountId = customerAccountIdSchema.make(crypto.randomUUID());
      await db.pool.query("insert into customer_accounts (id) values ($1)", [
        otherAccountId,
      ]);
      const otherBuyer = payment.customerApi({
        ...session,
        accountId: otherAccountId,
      });
      // Naming another buyer's purchase doesn't end it: the payment below works.
      const foreignReplacement = await otherBuyer.handle(begin(later));
      expect(foreignReplacement.status).toBe(409);

      const providerReady = Promise.withResolvers<void>();
      const releaseProvider = Promise.withResolvers<void>();
      payment.beforeProviderCreation(
        Effect.promise(() => {
          providerReady.resolve();
          return releaseProvider.promise;
        })
      );
      payment.abandonProviderOrder();
      const path = `/passes/purchases/${draft.orderId}`;
      const paying = api.handle(
        customerApiRequest({
          method: "POST",
          path: `${path}/payment`,
          body: {
            productKind: "unlimited",
            accepted: true,
            acceptedDocuments: draft.disclosure.documents.map(
              ({ key, hash }) => ({ key, hash })
            ),
            unlimitedEarlyStartAccepted: Boolean(
              draft.disclosure.earlyStartRequest
            ),
            displayedPriceFingerprint: draft.price.fingerprint,
            returnTarget: "native-app",
          },
        })
      );
      await Promise.race([
        providerReady.promise,
        paying.then((response) => {
          throw new Error(
            `Pay returned ${response.status} before provider creation`
          );
        }),
      ]);
      const replacementReady = Promise.withResolvers<void>();
      payment.beforePassPurchaseOrderLock(
        Effect.sync(replacementReady.resolve)
      );
      const replacing = api.handle(begin(later));
      try {
        await Promise.race([
          replacementReady.promise,
          replacing.then((response) => {
            throw new Error(
              `Replacement returned ${response.status} before reaching the order lock`
            );
          }),
        ]);
      } finally {
        releaseProvider.resolve();
      }
      const [paid, refused] = await Promise.all([paying, replacing]);
      expect(paid.status).toBe(200);
      expect(await paid.json()).toMatchObject({ status: "hosted" });
      expect(refused.status).toBe(409);
      const recovery = {
        _tag: "CustomerPassPurchaseRefused",
        reason: "payment-in-progress",
        orderId: draft.orderId,
      };
      expect(await refused.json()).toEqual(recovery);
      expect(await (await api.handle(begin(later))).json()).toEqual(recovery);
      const giftWithoutName = await api.handle(begin(giftReplacement));
      expect(giftWithoutName.status).toBe(409);
      expect(await giftWithoutName.json()).toEqual(recovery);
      const status = await api.handle(
        customerApiRequest({ method: "GET", path })
      );
      expect(await status.json()).toMatchObject({
        orderId: draft.orderId,
        status: "pending",
        paymentUrl: "https://nexi.test/payment",
      });
      expect(payment.providerOrders).toHaveLength(1);
      expect([...dotypos.reservations.values()]).toEqual(holdsBeforePay);
      const recorded = await db.pool.query(
        "select id, status from pass_purchases where id in ($1, $2, $3) order by valid_from",
        [first.orderId, draft.orderId, later.orderId]
      );
      expect(recorded.rows).toEqual([
        { id: first.orderId, status: "void" },
        { id: draft.orderId, status: "pending_payment" },
      ]);
      const approved = await approveMockWebhook(
        db,
        draft.orderId,
        dotypos.service
      );
      const settled = await db.pool.query(
        "select status from pass_purchases where id = $1",
        [draft.orderId]
      );
      expect(settled.rows).toEqual([{ status: "active" }]);
      expect(
        [...dotypos.reservations.values()].filter(
          ({ status }) => status === "CONFIRMED"
        )
      ).toHaveLength(unlimitedPassDays);

      const confirmedDays = [...dotypos.reservations.values()];
      await approved.expectRepeatsIgnored();
      // A renewal is the same order kind, linked to the pass it renews.
      await db.pool.query(
        "update pass_purchases set renews_pass_id = $1, auto_renew = true where id = $2",
        [first.orderId, draft.orderId]
      );
      await approved.expectRepeatsIgnored();
      // Staff ended the pass after it was paid.
      await db.pool.query(
        "update pass_purchases set status = 'cancelled', access_ends_on = valid_from where id = $1",
        [draft.orderId]
      );
      await approved.expectRepeatsIgnored();
      expect([...dotypos.reservations.values()]).toEqual(confirmedDays);
    });

    test("a restarted Unlimited purchase can't be paid twice or yield two passes", async () => {
      // The synthetic Dotypos numbers its bookings from the start again.
      const db = requireTestDatabase(await createBuyerDatabase());
      try {
        const payment = await integration(db, 2_000);
        const dotypos = makeUnlimitedDraftProvider();
        const api = payment.customerApi(session, undefined, dotypos.service);
        const startDate = getCurrentWorkspaceDate()
          .add({ days: 15 })
          .toString();
        // Every start is a new tab or device: it names no earlier purchase.
        const start = () =>
          api.handle(
            customerApiRequest({
              method: "POST",
              path: "/passes/purchases",
              body: {
                orderId: crypto.randomUUID(),
                locale: "en-US",
                product: {
                  kind: "unlimited",
                  selection: { tier: "reserved-desk", startDate },
                },
              },
            })
          );
        const parse = async (response: Response) => {
          const body = await response.json();
          expect(response.status).toBe(200);
          return Schema.decodeUnknownSync(CustomerPassPurchase)(body);
        };
        const pay = (draft: CustomerPassPurchase) =>
          api.handle(
            customerApiRequest({
              method: "POST",
              path: `/passes/purchases/${draft.orderId}/payment`,
              body: {
                productKind: "unlimited",
                accepted: true,
                acceptedDocuments: draft.disclosure.documents.map(
                  ({ key, hash }) => ({ key, hash })
                ),
                unlimitedEarlyStartAccepted: Boolean(
                  draft.disclosure.earlyStartRequest
                ),
                displayedPriceFingerprint: draft.price.fingerprint,
                returnTarget: "native-app",
              },
            })
          );
        const purchases = async () =>
          (
            await db.pool.query(
              "select id, status from pass_purchases where product = 'unlimited' order by created_at, id"
            )
          ).rows;

        // The abandoned tab's Pay is refused before a payment page opens.
        const abandoned = await parse(await start());
        const paying = await parse(await start());
        const refused = await pay(abandoned);
        expect(refused.status).toBe(409);
        expect(payment.providerOrders).toEqual([]);

        // The bank hasn't answered: a further start leads back to that payment.
        expect((await pay(paying)).status).toBe(200);
        payment.abandonProviderOrder();
        const blocked = await start();
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toEqual({
          _tag: "CustomerPassPurchaseRefused",
          reason: "payment-in-progress",
          orderId: paying.orderId,
        });
        expect(await purchases()).toEqual([
          { id: abandoned.orderId, status: "void" },
          { id: paying.orderId, status: "pending_payment" },
        ]);

        // The attempt ends unpaid, so the buyer starts over and pays that.
        await payment.notify("failure");
        const restarted = await parse(await start());
        expect((await pay(restarted)).status).toBe(200);
        expect(payment.providerOrders).toHaveLength(2);

        // The bank then reports the ended attempt as paid after all.
        await payment.recoverLatePayment(paying.orderId, dotypos.service);
        const [late] = (
          await db.pool.query(
            "select state, refund_state from payment_attempts where order_id = $1",
            [paying.orderId]
          )
        ).rows;
        expect(late).toEqual({ state: "paid", refund_state: "required" });

        await approveMockWebhook(db, restarted.orderId, dotypos.service);
        expect(await purchases()).toEqual([
          { id: abandoned.orderId, status: "void" },
          { id: paying.orderId, status: "void" },
          { id: restarted.orderId, status: "active" },
        ]);
        const booked = [...dotypos.reservations.values()].filter(
          ({ status }) => status !== "CANCELLED"
        );
        expect(booked).toHaveLength(unlimitedPassDays);
        expect(booked.every(({ status }) => status === "CONFIRMED")).toBe(true);
      } finally {
        await db.close();
      }
    });

    test("customer Pay verifies the buyer, current consent and price before opening Nexi", async () => {
      const db = requireTestDatabase(database);
      const purchase = await integration(db, 20_000);
      const originalHandoff = await Effect.runPromise(
        purchase.customerHandoff()
      );
      expect(
        await Effect.runPromise(purchase.reopenCustomerHandoff(originalHandoff))
      ).toBeUndefined();
      expect(await Effect.runPromise(purchase.customerStatus())).toEqual({
        orderId: purchase.orderId,
        tier: "open-space",
        entryCount: 5,
        status: "not_started",
      });
      const otherBuyer = {
        ...session,
        accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      };
      expect(
        await Effect.runPromise(purchase.customerStatus(otherBuyer))
      ).toEqual({ status: "not_found" });
      for (const reason of [
        purchase.customerPay({}, otherBuyer),
        purchase.customerPay({}, session, false),
      ]) {
        await expect(Effect.runPromise(reason)).rejects.toMatchObject({
          reason: "unavailable",
        });
      }
      await expect(
        Effect.runPromise(purchase.customerPay({ accepted: false }))
      ).rejects.toMatchObject({ reason: "consent-required" });
      expect(
        await Effect.runPromise(purchase.customerPay({ acceptedDocuments: [] }))
      ).toEqual({
        status: "terms_changed",
        disclosure: entryPackDisclosure,
      });
      expect(
        await Effect.runPromise(
          purchase.customerPay({ displayedPriceFingerprint: "0".repeat(64) })
        )
      ).toMatchObject({
        status: "pricing_changed",
        price: { fingerprint: purchase.initialFingerprint },
      });
      expect(await purchase.evidenceCount()).toBe(0);
      expect(purchase.providerOrders).toHaveLength(0);

      const nativeDestination = `deskohub://passes/purchases/${purchase.orderId}?after=payment`;
      expect(
        await Effect.runPromise(
          purchase.customerPay({ returnTarget: "native-app" })
        )
      ).toEqual({
        status: "hosted",
        statusUrl: nativeDestination,
        redirectUrl: "https://nexi.test/payment",
      });
      expect(purchase.providerOrders).toHaveLength(1);
      expect(await purchase.evidenceCount()).toBeGreaterThan(0);

      const statusPath = `/en-US/reservation/status/${purchase.orderId}`;
      const expectedStatus = {
        status: "status",
        orderId: purchase.orderId,
        checkoutPath: statusPath,
        statusPath,
      };
      expect(await Effect.runPromise(purchase.replayCustomerStart())).toEqual(
        expectedStatus
      );
      const [firstReturn] = purchase.providerReturns;
      assert(firstReturn);
      const { resultUrl, cancelUrl } = firstReturn;
      const reservations = Layer.mock(WorkspaceReservationRepository, {
        findPaymentReturnTarget: () => Effect.succeed(undefined),
      });
      const invokeReturn = (url: string, orderId = purchase.orderId) =>
        Effect.runPromise(
          handleCheckoutPaymentReturn(new Request(url), {
            params: Promise.resolve({ locale: "en-US", orderId }),
          }).pipe(Effect.provide(Layer.merge(db.layer, reservations)))
        );
      for (const url of [resultUrl, cancelUrl]) {
        const response = await invokeReturn(url);
        expect(response.headers.get("location")).toBe(nativeDestination);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      }
      const foreignDestination = new URL(resultUrl);
      foreignDestination.searchParams.set(
        "passReturnTarget",
        "https://example.invalid"
      );
      const duplicateDestination = new URL(resultUrl);
      duplicateDestination.searchParams.append("passReturnTarget", "web-app");
      const siteStatus = new URL(
        `/en-US/reservation/status/${purchase.orderId}`,
        resultUrl
      );
      for (const destination of [foreignDestination, duplicateDestination]) {
        expect(
          (await invokeReturn(destination.toString())).headers.get("location")
        ).toBe(siteStatus.toString());
      }
      const webAppDestination = new URL(resultUrl);
      webAppDestination.searchParams.set("passReturnTarget", "web-app");
      expect(
        (await invokeReturn(webAppDestination.toString())).headers.get(
          "location"
        )
      ).toBe(
        new URL(
          `/app/passes/purchases/${purchase.orderId}?after=payment`,
          resultUrl
        ).toString()
      );
      const unknownOrderId = orderIdSchema.make(crypto.randomUUID());
      expect(
        (await invokeReturn(resultUrl, unknownOrderId)).headers.get("location")
      ).toBe(
        new URL(
          `/en-US/reservation/status/${unknownOrderId}`,
          resultUrl
        ).toString()
      );
      await purchase.notify("success");
      expect(
        await Effect.runPromise(purchase.reopenCustomerHandoff(originalHandoff))
      ).toBe(statusPath);
      expect(await Effect.runPromise(purchase.customerStatus())).toMatchObject({
        status: "paid",
      });
      expect(await Effect.runPromise(purchase.replayCustomerStart())).toEqual(
        expectedStatus
      );
      expect(purchase.providerOrders).toHaveLength(1);
    });

    test("a pass invoice staff resend is pending while the reconciliation still sends it", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        requestedInvoice
      );
      payment.refuseInvoices(true);
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      const read = () =>
        db.pool
          .query(
            `select o.fulfillment_state, i.id as invoice_id, d.audience, d.state
             from orders o
             join invoices i on i.payment_attempt_id = o.active_payment_attempt_id
             join invoice_email_deliveries d on d.invoice_id = i.id
             where o.id = $1 order by d.audience`,
            [payment.orderId]
          )
          .then(({ rows }) => rows);
      const [{ invoice_id: invoiceId }] = await read();
      expect(await payment.recordResend(invoiceId)).toBe("pending");
      expect(await read()).toMatchObject([
        { fulfillment_state: "awaiting_delivery", state: "failed" },
        { fulfillment_state: "awaiting_delivery", state: "failed" },
      ]);

      payment.refuseInvoices(false);
      await payment.reconcile(Temporal.Now.instant().add({ minutes: 10 }));
      expect(await read()).toMatchObject([
        { fulfillment_state: "fulfilled", state: "accepted" },
        { fulfillment_state: "fulfilled", state: "accepted" },
      ]);
      expect(await payment.recordResend(invoiceId)).toBe("replayed");
    });

    test("retries only the failed internal invoice copy after confirming the purchase", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        requestedInvoice
      );
      payment.rejectInternalInvoice();
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      const read = () =>
        db.pool
          .query(
            `select o.fulfillment_state, a.id as attempt_id, i.id as invoice_id,
                d.audience, d.state, d.attempt_count
         from orders o join payment_attempts a on a.order_id = o.id
         join invoices i on i.payment_attempt_id = a.id
         join invoice_email_deliveries d on d.invoice_id = i.id
         where o.id = $1 order by d.audience`,
            [payment.orderId]
          )
          .then(({ rows }) => rows);
      const failed = await read();
      expect(failed).toMatchObject([
        {
          fulfillment_state: "awaiting_delivery",
          audience: "customer",
          state: "accepted",
          attempt_count: 1,
        },
        {
          fulfillment_state: "awaiting_delivery",
          audience: "internal",
          state: "failed",
          attempt_count: 1,
        },
      ]);
      expect(payment.mail).toHaveLength(1);
      const later = Temporal.Now.instant().add({ minutes: 10 });
      await payment.reconcile(later);
      await payment.reconcile(later);
      expect(await read()).toEqual([
        { ...failed[0], fulfillment_state: "fulfilled" },
        {
          ...failed[1],
          fulfillment_state: "fulfilled",
          state: "accepted",
          attempt_count: 2,
        },
      ]);
      expect(payment.attemptedKeys).toEqual([
        `entry-pack-purchase:${payment.orderId}`,
      ]);
      expect(payment.deliveryAttempts).toHaveLength(3);
      expect(payment.providerOrders).toEqual([]);
    });

    test.each([2_000, 115_000])(
      "requires a fresh quote on the exclusive Prague end date for voucher value %i",
      async (voucherValue) => {
        const db = requireTestDatabase(database);
        const payment = await integration(
          db,
          voucherValue,
          Temporal.Instant.from("2026-11-19T12:00:00Z")
        );

        const cutoff = Temporal.Instant.from("2027-01-18T23:00:00Z");
        const response = await payment.customerApi(session, cutoff).handle(
          customerApiRequest({
            method: "GET",
            path: `/passes/purchases/${payment.orderId}`,
          })
        );
        expect(response.status).toBe(200);
        const status = await response.json();
        expect(status).toMatchObject({
          status: "expired",
          productKind: "entry-pack",
        });
        expect(status).not.toHaveProperty("resumePath");

        await expect(payment.pay(cutoff)).rejects.toMatchObject({
          _tag: "EntryPackPurchaseError",
          reason: "quote-expired",
        });
        expect(payment.providerOrders).toEqual([]);
        const attempts = await db.pool.query(
          "select id from payment_attempts where order_id = $1",
          [payment.orderId]
        );
        expect(attempts.rows).toEqual([]);
      }
    );

    test("an Unlimited draft loses its resume link when the first service day ends before its hold", async () => {
      const db = requireTestDatabase(database);
      const cutoff = Temporal.Instant.from("2030-01-15T23:00:00Z");
      const purchase = await integration(
        db,
        2_000,
        cutoff.subtract({ minutes: 2 })
      );
      await db.pool.query(
        `update pass_purchases
         set product = 'unlimited', entry_count = null, unlimited_coffee = false,
             valid_from = '2030-01-15', valid_until = '2030-02-14',
             holds_expire_at = '2030-01-15T23:10:00Z'
         where id = $1`,
        [purchase.orderId]
      );
      const request = () =>
        customerApiRequest({
          method: "GET",
          path: `/passes/purchases/${purchase.orderId}`,
        });
      const open = await purchase
        .customerApi(session, cutoff.subtract({ milliseconds: 1 }))
        .handle(request());
      expect(open.status).toBe(200);
      expect(await open.json()).toMatchObject({
        status: "not_started",
        productKind: "unlimited",
        resumePath: expect.stringContaining("step=pay"),
      });
      const expired = await purchase
        .customerApi(session, cutoff)
        .handle(request());
      expect(expired.status).toBe(200);
      const status = await expired.json();
      expect(status).toMatchObject({
        status: "expired",
        productKind: "unlimited",
      });
      expect(status).not.toHaveProperty("resumePath");
    });

    test.each([2_000, 115_000])(
      "refuses locked admission when Prague midnight crosses after Pay for voucher value %i",
      async (voucherValue) => {
        const db = requireTestDatabase(database);
        const payment = await integration(
          db,
          voucherValue,
          Temporal.Instant.from("2026-11-19T12:00:00Z")
        );
        payment.advanceDuringPay();
        await expect(
          payment.pay(Temporal.Instant.from("2027-01-18T22:59:59Z"))
        ).rejects.toMatchObject({
          _tag: "PaymentLifecycleStateError",
          message: "The Entry pack quote expired. Request a new quote.",
        });
        const attempts = await db.pool.query(
          "select id from payment_attempts where order_id = $1",
          [payment.orderId]
        );
        expect(attempts.rows).toEqual([]);
        expect(payment.providerOrders).toEqual([]);
      }
    );

    test("admits buyer voucher, releases it on terminal failure and redeems it on verified late capture", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      expect(await payment.pay()).toMatchObject({ status: "pending" });
      expect(payment.providerOrders).toHaveLength(1);
      const claims = () =>
        db.pool.query(
          `select vr.state, vr.dotypos_customer_id, pa.workspace_reservation_id
         from voucher_redemptions vr join payment_attempts pa on pa.id = vr.payment_attempt_id
         where pa.order_id = $1`,
          [payment.orderId]
        );
      expect((await claims()).rows).toEqual([
        {
          state: "reserved",
          dotypos_customer_id: dotyposCustomerId,
          workspace_reservation_id: null,
        },
      ]);
      await payment.notify("failure");
      expect((await claims()).rows[0]?.state).toBe("released");
      expect(
        (
          await db.pool.query(
            "select status from pass_purchases where id = $1",
            [payment.orderId]
          )
        ).rows
      ).toEqual([{ status: "void" }]);
      await payment.notify("success");
      await payment.notify("success");
      expect((await claims()).rows[0]?.state).toBe("redeemed");
      expect(
        (
          await db.pool.query(
            "select status from pass_purchases where id = $1",
            [payment.orderId]
          )
        ).rows
      ).toEqual([{ status: "active" }]);
      expect(paymentEvents(payment.analyticsMessages)).toEqual([
        ["payment started", 1130],
        ["payment failed", 1130],
        ["payment completed", 1130],
      ]);
      expect(payment.mail).toHaveLength(1);
      expect(payment.mail[0]).toMatchObject({
        to: { email },
        idempotencyKey: `entry-pack-purchase:${payment.orderId}`,
      });
    });

    test("a withdrawn pack whose payment was recovered late keeps its voucher given back", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      await payment.pay();
      await payment.notify("failure");
      await payment.notify("success");
      const claim = async () =>
        (
          await db.pool.query(
            `select vr.state, vr.release_reason from voucher_redemptions vr
             join payment_attempts pa on pa.id = vr.payment_attempt_id
             where pa.order_id = $1`,
            [payment.orderId]
          )
        ).rows;
      expect(await claim()).toEqual([
        { state: "redeemed", release_reason: null },
      ]);
      const submittedAt = Temporal.Now.instant();
      await db.pool.query(
        "update pass_purchases set buyer_confirmation_delivered_at = $2 where id = $1",
        [payment.orderId, submittedAt.subtract({ minutes: 1 }).toString()]
      );
      const paid = currencyCZK(113_000);
      await Effect.runPromise(
        Effect.flatMap(WithdrawalRepository, (withdrawals) =>
          withdrawals.record({
            contract: { kind: "entry-pack", id: payment.orderId },
            accountId,
            locale: "en-US",
            contractLabel: "Synthetic pack",
            statementName: "Fixture Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmount: paid,
            refundAmount: paid,
            refundBasis: { kind: "full" },
            prepareContract: prepareEntryPackWithdrawal(payment.orderId),
          })
        ).pipe(
          Effect.provide(WithdrawalRepository.Default),
          Effect.provide(db.layer)
        )
      );
      const released = [
        { state: "released", release_reason: "customer_withdrawal" },
      ];
      expect(await claim()).toEqual(released);
      await payment.notify("success");
      await payment.reconcile(submittedAt.add({ minutes: 10 }));
      expect(await claim()).toEqual(released);
    });

    test.each([2_000, 115_000])(
      "retries confirmation through reconciliation with frozen buyer accounting for voucher value %i",
      async (voucherValue) => {
        const db = requireTestDatabase(database);
        const internal = voucherValue === 115_000;
        const address = {
          line1: "Synthetic 8",
          city: "Praha",
          postalCode: "11000",
          country: "CZ",
        };
        const billing: ReservationBillingSelection = internal
          ? {
              purpose: "business",
              invoice: "required",
              buyer: {
                kind: "business",
                legalName: "Fixture Buyer Company",
                companyId: companyRegistrationIdSchema.make("12345678"),
                address,
              },
            }
          : { purpose: "personal", invoice: "requested", address };
        const frozenBuyer =
          billing.purpose === "business"
            ? billing.buyer
            : { kind: "person", legalName: "Fixture Buyer", address };
        const payment = await integration(db, voucherValue, undefined, billing);
        payment.rejectNextEmail();
        expect(await payment.pay()).toMatchObject({
          status: internal ? "paid" : "hosted",
        });
        payment.changeBuyerName("Changed Buyer Profile");
        if (!internal)
          await expect(payment.notify("success")).rejects.toBeDefined();
        const progress = () =>
          db.pool.query(
            "select payment_state, fulfillment_state from orders where id = $1",
            [payment.orderId]
          );
        expect((await progress()).rows).toEqual([
          { payment_state: "paid", fulfillment_state: "not_started" },
        ]);
        const later = Temporal.Now.instant().add({ minutes: 10 });
        await payment.reconcile(later);
        await payment.reconcile(later);
        expect((await progress()).rows).toEqual([
          { payment_state: "paid", fulfillment_state: "fulfilled" },
        ]);
        expect(payment.attemptedKeys).toEqual([
          `entry-pack-purchase:${payment.orderId}`,
          `entry-pack-purchase:${payment.orderId}`,
        ]);
        expect(payment.mail).toHaveLength(1);
        expect(payment.providerOrders).toHaveLength(internal ? 0 : 1);
        const accountingRows = await db.pool.query<{
          attempt_id: string;
          invoice_id: string;
        }>(
          `select pa.id as attempt_id, i.id as invoice_id
           from payment_attempts pa
           left join invoices i on i.payment_attempt_id = pa.id
           where pa.order_id = $1`,
          [payment.orderId]
        );
        expect(accountingRows.rows).toHaveLength(1);
        const [row] = accountingRows.rows;
        assert(row);
        expect(payment.invoiceDeliveries).toEqual(new Set([row.invoice_id]));
        const { snapshot, invoice } = await payment.readAccounting(
          row.attempt_id,
          row.invoice_id
        );
        expect(snapshot).toMatchObject({
          orderId: payment.orderId,
          dotyposCustomerId,
          buyer: frozenBuyer,
          billing,
          delivery: { email },
          quote: { discountedSubtotal: { value: 115_000 - voucherValue } },
        });
        expect(invoice).toMatchObject({
          workspaceReservationId: null,
          paymentAttemptId: row.attempt_id,
          document: {
            documentKind: "pass-purchase",
            orderId: payment.orderId,
            buyer: frozenBuyer,
            delivery: { email },
          },
        });
        expect(
          invoice && getInvoicePresentation(invoice.document, null).lines
        ).toHaveLength(2);
      }
    );

    test.each([
      ["the buyer", undefined],
      ["a gift recipient", "unopened-page-gift"],
    ])(
      "creates the missing payment page when the buyer of a pack for %s pays again",
      async (_holder, recipient) => {
        const db = requireTestDatabase(database);
        const payment = await integration(
          db,
          2_000,
          undefined,
          undefined,
          undefined,
          recipient && testEmailAddress(recipient)
        );
        payment.rejectNextCreation();
        expect(await payment.payOnWebsite()).toEqual({
          status: "purchase_error",
          reason: "unavailable",
          paymentPageUnavailable: true,
        });
        const evidence = await payment.evidenceCount();

        expect(await payment.pay()).toMatchObject({ status: "hosted" });

        expect(payment.providerOrders).toHaveLength(2);
        expect(new Set(payment.providerOrders).size).toBe(1);
        expect(await payment.evidenceCount()).toBe(evidence);
        const { rows } = await db.pool.query(
          `select pa.state, vr.state as claim from payment_attempts pa
           join voucher_redemptions vr on vr.payment_attempt_id = pa.id
           where pa.order_id = $1`,
          [payment.orderId]
        );
        expect(rows).toEqual([{ state: "pending", claim: "reserved" }]);
        await payment.notify("success");
        expect(await payment.pay()).toMatchObject({ status: "paid" });
      }
    );

    test("creates one page when the buyer presses Pay twice after a failed creation", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      payment.rejectNextCreation();
      await expect(payment.pay()).rejects.toBeDefined();

      const answers = await Promise.all([
        payment.payUnderAccountLock(),
        payment.payUnderAccountLock(),
      ]);

      expect(answers.map(({ status }) => status).sort()).toEqual([
        "hosted",
        "pending",
      ]);
      expect(payment.providerOrders).toHaveLength(2);
      await payment.notify("failure");
    });

    test("creates no second page while the provider holds an order nobody can open", async () => {
      const payment = await integration(requireTestDatabase(database), 2_000);
      payment.rejectNextCreation();
      await expect(payment.pay()).rejects.toBeDefined();
      payment.holdLatestOrder();

      expect(await payment.pay()).toMatchObject({ status: "pending" });

      expect(payment.providerOrders).toHaveLength(1);
    });

    test.each([false, true])(
      "reconciles abandoned Nexi holds and releases claims (attached page %p)",
      async (attached) => {
        const db = requireTestDatabase(database);
        const payment = await integration(db, 2_000);
        if (attached) {
          expect(await payment.pay()).toMatchObject({ status: "hosted" });
          payment.abandonProviderOrder();
        } else {
          payment.rejectNextCreation();
          await expect(payment.pay()).rejects.toBeDefined();
        }
        const later = Temporal.Now.instant().add({ minutes: 31 });
        const read = () =>
          db.pool.query(
            `select p.status, pa.state, vr.state as claim
           from pass_purchases p join payment_attempts pa on pa.order_id = p.id
           join voucher_redemptions vr on vr.payment_attempt_id = pa.id
           where p.id = $1 order by pa.created_at, pa.id`,
            [payment.orderId]
          );
        if (attached)
          expect(await payment.pay(later)).toMatchObject({ status: "pending" });
        expect((await read()).rows).toEqual([
          {
            status: "pending_payment",
            state: attached ? "pending" : "created",
            claim: "reserved",
          },
        ]);
        await payment.reconcile(later);
        expect((await read()).rows).toEqual([
          {
            status: "void",
            state: attached ? "expired" : "failed",
            claim: "released",
          },
        ]);
        expect(await payment.pay(later)).toMatchObject({ status: "pending" });
        expect(payment.providerOrders).toHaveLength(1);
        if (attached) payment.confirmProviderOrderEnded();
        expect(
          await payment.pay(later, await payment.retryApproval())
        ).toMatchObject({ status: "hosted" });
        expect(payment.providerOrders).toHaveLength(2);
        expect((await read()).rows.map(({ claim }) => claim)).toEqual([
          "released",
          "reserved",
        ]);
      }
    );

    test("counts one paid pass once when its payment callback repeats, without an identifier or the stored time", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      await payment.pay();
      await Promise.all([payment.notify("success"), payment.notify("success")]);
      await payment.notify("success");
      await payment.status();

      expect(paymentEvents(payment.analyticsMessages)).toEqual([
        ["payment started", 1130],
        ["payment completed", 1130],
      ]);
      const attempts = await db.pool.query(
        "select id, provider_order_id from payment_attempts where order_id = $1",
        [payment.orderId]
      );
      const sent = JSON.stringify(payment.analyticsMessages);
      for (const identifier of [
        payment.orderId,
        attempts.rows[0]?.id,
        attempts.rows[0]?.provider_order_id,
        accountId,
        dotyposCustomerId,
        email,
      ]) {
        expect(identifier).toBeTruthy();
        expect(sent).not.toContain(identifier);
      }

      const stored = await db.pool.query<{ readonly paid_at: string }>(
        "select paid_at from orders where id = $1",
        [payment.orderId]
      );
      const paidAt = Temporal.Instant.from(stored.rows[0].paid_at);
      const completedAt = payment.analyticsMessages.at(-1)?.timestamp;
      const inPrague = (instant?: Temporal.Instant) =>
        instant?.toZonedDateTimeISO("Europe/Prague");
      expect(inPrague(completedAt)?.toPlainTime().toString()).toBe("12:00:00");
      expect(inPrague(completedAt)?.toPlainDate().toString()).toBe(
        String(inPrague(paidAt)?.toPlainDate())
      );
    });

    test("records a superseded capture for refund without replacing the current attempt", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      await payment.pay();
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      const approval = await payment.retryApproval();
      await payment.pay(undefined, approval);
      expect(payment.providerOrders).toHaveLength(2);
      await payment.notify("success");
      expect(
        (
          await db.pool.query(
            "select status from pass_purchases where id = $1",
            [payment.orderId]
          )
        ).rows
      ).toEqual([{ status: "pending_payment" }]);
      const attempts = await db.pool.query(
        "select state, refund_state from payment_attempts where order_id = $1 order by created_at, id",
        [payment.orderId]
      );
      expect(attempts.rows).toEqual([
        { state: "paid", refund_state: "required" },
        { state: "pending", refund_state: "not_required" },
      ]);
      // The late capture is refunded, so it isn't a sale.
      expect(paymentEvents(payment.analyticsMessages)).toEqual([
        ["payment started", 1130],
        ["payment failed", 1130],
        ["payment started", 1130],
      ]);
      expect(payment.mail).toHaveLength(0);
    });

    test("uses an internal paid attempt for a fully covered pack", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 115_000);
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      expect(payment.providerOrders).toEqual([]);
      expect(paymentEvents(payment.analyticsMessages)).toEqual([
        ["payment completed", 0],
      ]);
      expect(payment.mail).toHaveLength(1);
      expect(payment.invitations).toHaveLength(0);
      expect(
        (
          await db.pool.query(
            `select pa.provider, pa.amount_value, vr.state from payment_attempts pa
         join voucher_redemptions vr on vr.payment_attempt_id = pa.id where pa.order_id = $1`,
            [payment.orderId]
          )
        ).rows
      ).toEqual([{ provider: "internal", amount_value: 0, state: "redeemed" }]);
    });

    test("records the earliest verified buyer confirmation delivery for the current paid Entry pack attempt", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      const readPurchase = () =>
        Effect.runPromise(
          Effect.flatMap(WorkspaceDatabase, ({ db }) =>
            db
              .select({
                attemptId: orders.activePaymentAttemptId,
                deliveredAt: passPurchases.buyerConfirmationDeliveredAt,
              })
              .from(passPurchases)
              .innerJoin(orders, eq(orders.id, passPurchases.id))
              .where(eq(passPurchases.id, payment.orderId))
          ).pipe(
            Effect.map(([purchase]) => {
              assert(purchase);
              return purchase;
            }),
            Effect.provide(db.layer)
          )
        );
      await payment.pay();
      const staleAttempt = (await readPurchase()).attemptId;
      assert(staleAttempt);
      await payment.notify("failure");
      payment.confirmProviderOrderEnded();
      await payment.pay(undefined, await payment.retryApproval());
      const currentAttempt = (await readPurchase()).attemptId;
      assert(currentAttempt);
      expect(currentAttempt).not.toBe(staleAttempt);

      const tags = {
        category: "entry_pack_purchase",
        orderId: payment.orderId,
        paymentAttemptId: currentAttempt,
        deploymentEnvironment: env.VERCEL_ENV,
      };
      const webhookSecret = syntheticWebhookSecret();
      const webhookServices = Layer.merge(
        db.layer,
        Layer.succeed(ResendWebhookConfig, {
          apiKey: "re_test",
          deploymentEnvironment: tags.deploymentEnvironment,
          webhookSecret,
        })
      );
      const start = Temporal.Instant.fromEpochMilliseconds(Date.now());
      const report = (
        minutes: number,
        reportTags: Record<string, string> = tags,
        type = "email.delivered"
      ) => {
        const { request } = signedResendWebhookRequest({
          secret: webhookSecret,
          payload: resendEmailEvent({
            type,
            emailId: "entry-pack-confirmation-email",
            createdAt: start.add({ minutes }).toString(),
            tags: reportTags,
          }),
        });
        return Effect.runPromise(
          ingestDeliveryReport(request, [
            entryPackConfirmationDeliveryReports,
            unlimitedConfirmationDeliveryReports,
          ]).pipe(Effect.provide(webhookServices))
        );
      };
      const purchaseNotCurrent = {
        status: "ignored",
        reason: "purchase_not_current",
      };

      expect(await report(1)).toEqual(purchaseNotCurrent);
      await payment.notify("success", 1);
      expect(payment.mail).toHaveLength(1);
      expect(payment.mail[0]).toMatchObject({
        idempotencyKey: `entry-pack-purchase:${payment.orderId}`,
        tags: [tags.category],
        sensitiveContent: true,
      });
      expect(payment.mail[0]?.metadata).toEqual({
        orderId: tags.orderId,
        paymentAttemptId: tags.paymentAttemptId,
        deploymentEnvironment: tags.deploymentEnvironment,
      });
      expect(
        await report(2, { ...tags, paymentAttemptId: staleAttempt })
      ).toEqual(purchaseNotCurrent);
      expect(
        await report(3, { ...tags, category: "unlimited_pass_purchase" })
      ).toEqual(purchaseNotCurrent);
      expect(await report(4, { category: tags.category })).toEqual({
        status: "ignored",
        reason: "deployment_environment_missing",
      });
      expect(
        await report(4, {
          category: tags.category,
          deploymentEnvironment: tags.deploymentEnvironment,
          orderId: tags.orderId,
        })
      ).toEqual({ status: "ignored", reason: "metadata_missing" });
      expect(await report(5, tags, "email.bounced")).toEqual({
        status: "ignored",
        reason: "non_delivery_event",
      });
      expect((await readPurchase()).deliveredAt).toBeNull();

      expect(await report(10)).toEqual({ status: "processed" });
      expect(await report(8)).toEqual({ status: "processed" });
      expect(await report(12)).toEqual({ status: "processed" });
      expect((await readPurchase()).deliveredAt?.toString()).toBe(
        start.add({ minutes: 8 }).toString()
      );
    });

    test("fulfills simultaneous gifts when the pool has one lock permit", async () => {
      const db = requireTestDatabase(database);
      const recipients = [
        "concurrent-gift-first",
        "concurrent-gift-second",
      ].map(testEmailAddress);
      const purchases = await Promise.all(
        recipients.map((holderEmail) =>
          integration(db, 115_000, undefined, undefined, undefined, holderEmail)
        )
      );
      const signal = AbortSignal.timeout(5_000);
      const paid = await Promise.all(
        purchases.map((purchase) => purchase.pay(undefined, undefined, signal))
      );
      expect(paid.map(({ status }) => status)).toEqual(["paid", "paid"]);
      for (const [index, purchase] of purchases.entries()) {
        expect(purchase.invitations).toHaveLength(1);
        expect(purchase.invitations[0]?.to).toEqual({
          email: recipients[index],
        });
        expect(purchase.mail).toHaveLength(1);
        expect(purchase.mail[0]?.to).toEqual({ email });
      }
    });

    /** A paid gift that no process has delivered. */
    const payUndeliveredGift = async (recipient: string) => {
      const db = requireTestDatabase(database);
      const gift = await integration(
        db,
        2_000,
        undefined,
        requestedInvoice,
        undefined,
        testEmailAddress(recipient)
      );
      gift.stopBeforeDelivery();
      await gift.pay();
      await gift.notify("success");
      const fulfillmentState = async () =>
        (
          await db.pool.query(
            "select payment_state, fulfillment_state from orders where id = $1",
            [gift.orderId]
          )
        ).rows;
      expect(await fulfillmentState()).toEqual([
        { payment_state: "paid", fulfillment_state: "not_started" },
      ]);
      expect([...gift.mail, ...gift.invitations]).toEqual([]);
      return { ...gift, fulfillmentState };
    };
    const expectGiftDelivered = async (
      gift: Awaited<ReturnType<typeof payUndeliveredGift>>
    ) => {
      expect(await gift.fulfillmentState()).toEqual([
        { payment_state: "paid", fulfillment_state: "fulfilled" },
      ]);
      expect(gift.invitations).toHaveLength(1);
      expect(gift.invoiceDeliveries.size).toBe(1);
      // One customer invoice and one for the operator.
      expect(new Set(gift.deliveryAttempts).size).toBe(2);
      expect(gift.deliveryAttempts).toHaveLength(2);
    };

    test("the website and the backend deliver one gift once between them", async () => {
      const gift = await payUndeliveredGift("two-runner-gift-recipient");
      const runs = await Promise.all([
        gift.deliver(),
        gift.deliver(),
        gift.deliver(),
      ]);
      expect(runs.every(Exit.isSuccess)).toBe(true);
      await gift.deliver();
      await expectGiftDelivered(gift);
      expect(gift.mail).toHaveLength(1);
    });

    test.each([
      {
        step: "the gift invitation",
        isStep: (key: string) => key.startsWith("entry-pack-gift-invitation:"),
      },
      {
        step: "the buyer's receipt",
        isStep: (key: string) => key.startsWith("entry-pack-purchase:"),
      },
    ])(
      "another process finishes a gift whose delivery stopped after $step",
      async ({ step, isStep }) => {
        const gift = await payUndeliveredGift(
          `stopped-gift-${step.split(" ").at(-1)}`
        );
        gift.afterAcceptedEmail((key) =>
          isStep(key) ? Effect.interrupt : Effect.void
        );
        expect(Exit.isFailure(await gift.deliver())).toBe(true);
        expect(await gift.fulfillmentState()).toEqual([
          { payment_state: "paid", fulfillment_state: "not_started" },
        ]);

        gift.afterAcceptedEmail(() => Effect.void);
        await Promise.all([gift.deliver(), gift.deliver()]);
        await expectGiftDelivered(gift);
        // A receipt sent again repeats its key, so the mail server drops it.
        expect(new Set(gift.attemptedKeys)).toEqual(
          new Set([`entry-pack-purchase:${gift.orderId}`])
        );

        // So does an invitation whose sending was never recorded: the
        // scheduled job asks for it once more and then has it recorded.
        const later = Temporal.Now.instant().add({ minutes: 20 });
        await gift.reconcile(later);
        const asked = gift.invitations.length;
        await gift.reconcile(later);
        expect(gift.invitations).toHaveLength(asked);
        expect(
          new Set(gift.invitations.map(({ idempotencyKey }) => idempotencyKey))
        ).toEqual(new Set([`entry-pack-gift-invitation:${gift.orderId}:0`]));
      }
    );

    test.each([2_000, 115_000])(
      "issues a holder-only gift after paid settlement with voucher value %i",
      async (voucherValue) => {
        const db = requireTestDatabase(database);
        const internal = voucherValue === 115_000;
        const holderEmail = testEmailAddress(
          internal ? "internal-gift-recipient" : "provider-gift-recipient"
        );
        const existingHolder = internal
          ? undefined
          : customerAccountIdSchema.make(crypto.randomUUID());
        if (existingHolder) {
          await db.pool.query(
            "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
            [existingHolder, "synthetic-linked-gift-holder"]
          );
          await db.pool.query(
            'insert into auth."user" (id, name, email, email_verified) values ($1, $2, $3, true)',
            [existingHolder, "", holderEmail]
          );
        }
        const payment = await integration(
          db,
          voucherValue,
          undefined,
          undefined,
          undefined,
          holderEmail
        );
        const {
          orderId,
          initialPurchase: { holderAccountId, validFrom },
        } = payment;
        if (existingHolder) expect(holderAccountId).toBe(existingHolder);
        const readGift = () =>
          Effect.runPromise(
            readEntryPackGiftState(orderId).pipe(Effect.provide(db.layer))
          );
        const markClaimed = (
          id: typeof holderAccountId,
          at: Temporal.Instant
        ) =>
          Effect.runPromise(
            claimEntryPackGifts(id, at).pipe(Effect.provide(db.layer))
          );
        const quote = (id: typeof holderAccountId) =>
          Effect.runPromise(
            loadEntryPackRedemption(db.db, {
              passId: orderId,
              holderAccountId: id,
              date: validFrom,
            })
          );
        const resend = (id: typeof holderAccountId, at: Temporal.Instant) =>
          Effect.runPromise(
            queueEntryPackGiftResend(orderId, id).pipe(
              WorkspaceLockSections.passPurchaseFulfillment(orderId),
              Effect.provide(
                Layer.merge(
                  db.layer,
                  WorkspaceDatabaseAdvisoryLock.makeLayer(db.databasePool)
                )
              ),
              atInstant(at)
            )
          );
        const resolve = (secret: string, at: Temporal.Instant) =>
          Effect.runPromise(
            resolveEntryPackGiftInvitation(secret).pipe(
              Effect.provide(Layer.merge(db.layer, SealedStateKeys.Default)),
              atInstant(at)
            )
          );
        const extractContext = (message: EmailMessage) => {
          const href = message.html?.match(
            /href="([^"]*\/auth\/sign-in\?gift-sign-in=1#[^"]+)"/
          )?.[1];
          if (!href)
            throw new Error("Gift email did not link to site sign-in.");
          const link = new URL(href);
          expect(link.search).toBe("?gift-sign-in=1");
          const context = new URLSearchParams(link.hash.slice(1)).get("gift");
          if (!context) throw new Error("The sign-in link lacks gift context.");
          return context;
        };

        const beforePayment = Temporal.Now.instant();
        expect(await readGift()).toEqual({
          invitation: "not_sent",
          claimed: false,
          canResend: false,
        });
        expect(await resend(accountId, beforePayment)).toBe(false);
        expect(payment.invitations).toHaveLength(0);
        if (!internal) payment.rejectNextInvitation();
        expect(await payment.pay()).toMatchObject({
          status: internal ? "paid" : "hosted",
        });
        if (!internal) {
          expect(payment.invitations).toHaveLength(0);
          await payment.notify("success");
          await payment.notify("success");
        }
        expect(payment.mail).toHaveLength(1);
        expect(payment.invitations).toHaveLength(1);
        expect(await readGift()).toMatchObject({
          invitation: internal ? "sent" : "pending",
          claimed: false,
        });
        const [first] = payment.invitations;
        assert(first);
        expect(first.to).toEqual({ email: holderEmail });
        expect(first.sensitiveContent).toBe(true);
        expect(first.html?.includes("Claim your pass")).toBe(true);
        expect(first.html?.includes("coffee when you book")).toBe(true);
        expect(first.html?.includes("invoice")).toBe(false);
        expect(payment.mail[0]?.html?.includes("emailed an invitation")).toBe(
          internal
        );
        const secret = extractContext(first);
        const later = Temporal.Now.instant().add({ minutes: 20 });
        if (!internal) {
          await payment.reconcile(later);
          await payment.reconcile(later);
          expect(payment.invitations).toHaveLength(2);
          expect(payment.invitations[1]?.idempotencyKey).toBe(
            first.idempotencyKey
          );
          expect(payment.invitations[1]?.html === first.html).toBe(true);
          expect(payment.mail).toHaveLength(1);
        }
        expect(await readGift()).toMatchObject({
          invitation: "sent",
          claimed: false,
        });
        expect(await resolve(secret, later)).toEqual({
          orderId,
          email: holderEmail,
          holderAccountId,
        });
        expect(
          await resolve(`${secret.slice(0, -2)}!!`, later)
        ).toBeUndefined();
        expect(
          await resolve(secret, later.add({ hours: 7 * 24 }))
        ).toBeUndefined();
        expect(await resend(holderAccountId, later)).toBe(false);
        await expect(quote(holderAccountId)).rejects.toBeDefined();
        if (internal) await markClaimed(holderAccountId, later);
        expect((await readGift()).claimed).toBe(false);

        if (internal) {
          const resendSignal = AbortSignal.timeout(5_000);
          expect(await payment.resendAsBuyer(later, resendSignal)).toBe(
            "queued"
          );
          expect(await payment.resendAsBuyer(later, resendSignal)).toBe(
            "unavailable"
          );
          expect(await resolve(secret, later)).toBeUndefined();
          await payment.reconcile(later.add({ minutes: 1 }));
          expect(payment.invitations).toHaveLength(2);
          expect(payment.invitations[1]?.idempotencyKey).not.toBe(
            first.idempotencyKey
          );
        }
        const latestInvitation = payment.invitations.at(-1);
        assert(latestInvitation);
        const currentSecret = extractContext(latestInvitation);
        await db.pool.query(
          'update auth."user" set email_verified = true where id = $1',
          [holderAccountId]
        );
        await markClaimed(holderAccountId, beforePayment);
        await markClaimed(accountId, later);
        expect((await readGift()).claimed).toBe(false);
        if (!internal) {
          await db.pool.query(
            "update payment_attempts set refund_state = 'required' where order_id = $1",
            [orderId]
          );
          expect(await resolve(currentSecret, later)).toBeUndefined();
          await markClaimed(holderAccountId, later);
          expect((await readGift()).claimed).toBe(false);
          await db.pool.query(
            "update payment_attempts set refund_state = 'not_required' where order_id = $1",
            [orderId]
          );
        }
        await markClaimed(holderAccountId, later.add({ minutes: 2 }));
        await markClaimed(holderAccountId, later.add({ minutes: 3 }));
        expect(await readGift()).toMatchObject({
          claimed: true,
          canResend: false,
        });
        expect(
          await resolve(currentSecret, later.add({ minutes: 4 }))
        ).toBeUndefined();
        expect(await resend(accountId, later.add({ hours: 1 }))).toBe(false);
        await expect(quote(accountId)).rejects.toBeDefined();
        expect(await quote(holderAccountId)).toMatchObject({
          passId: orderId,
          holderAccountId,
        });
        if (!internal) {
          await db.pool.query(
            "update payment_attempts set refund_state = 'required' where order_id = $1",
            [orderId]
          );
          await expect(quote(holderAccountId)).rejects.toBeDefined();
        }
      }
    );

    test("keeps a replacement invitation queued until its own holder is locked", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        undefined,
        undefined,
        testEmailAddress("gift-holder-before-lock")
      );
      const replacementEmail = testEmailAddress("gift-holder-after-transfer");
      const replacement = customerAccountIdSchema.make(crypto.randomUUID());
      await db.pool.query("insert into customer_accounts (id) values ($1)", [
        replacement,
      ]);
      await db.pool.query(
        `insert into auth."user" (id,email,name,email_verified,created_at,updated_at)
          values ($1,$2,'Fixture replacement holder',true,now(),now())`,
        [replacement, replacementEmail]
      );
      payment.beforePassPurchaseOrderLock(
        Effect.gen(function* () {
          const { db: workspaceDb } = yield* WorkspaceDatabase;
          const [purchase] = yield* workspaceDb
            .select()
            .from(passPurchases)
            .where(eq(passPurchases.id, payment.orderId));
          if (!purchase) throw new Error("Missing fixture purchase");
          yield* applyPackAdjustment({
            requestId: crypto.randomUUID(),
            passId: payment.orderId,
            reason: "Synthetic holder correction",
            change: {
              _tag: "reassign",
              expectedHolderAccountId: purchase.holderAccountId,
              expectedHolderVersion: purchase.holderVersion,
              holderAccountId: replacement,
            },
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              db.layer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(db.databasePool),
              Layer.succeed(CurrentAdministrator, { accountId, email })
            )
          ),
          Effect.orDie
        )
      );

      expect(await payment.pay()).toMatchObject({ status: "paid" });
      expect(payment.invitations).toHaveLength(0);
      const pending = await db.pool.query(
        `select holder_account_id, generation, attempts, next_attempt_at
           from entry_pack_gift_invitations where order_id=$1`,
        [payment.orderId]
      );
      expect(pending.rows[0]).toMatchObject({
        holder_account_id: replacement,
        generation: 1,
        attempts: 0,
      });
      expect(pending.rows[0]?.next_attempt_at).not.toBeNull();
      await payment.reconcile(Temporal.Now.instant().add({ minutes: 10 }));
      expect(payment.invitations).toHaveLength(1);
      expect(payment.invitations[0]?.to).toEqual({ email: replacementEmail });
    });

    test("allows the paid buyer confirmation when holder deletion blocks the invitation", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        undefined,
        undefined,
        testEmailAddress("deleting-gift-recipient")
      );
      await db.pool.query(
        'update auth."user" set deletion_requested_at = now() where id = $1',
        [payment.initialPurchase.holderAccountId]
      );
      expect(await payment.pay()).toMatchObject({ status: "paid" });
      expect(payment.invitations).toHaveLength(0);
      expect(payment.mail).toHaveLength(1);
    });

    test("preserves bookability of a paid gift from before gift activation tracking", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        undefined,
        undefined,
        testEmailAddress("legacy-gift-recipient")
      );
      await payment.pay();
      const {
        orderId,
        initialPurchase: { holderAccountId, validFrom },
      } = payment;
      await db.pool.query(
        "delete from entry_pack_gift_invitations where order_id = $1",
        [orderId]
      );
      await db.pool.query(
        "update pass_purchases set gift_issued_at = null where id = $1",
        [orderId]
      );

      expect(
        await Effect.runPromise(
          readEntryPackGiftState(orderId).pipe(Effect.provide(db.layer))
        )
      ).toEqual({ invitation: "not_sent", claimed: false, canResend: true });
      expect(
        await Effect.runPromise(
          loadEntryPackRedemption(db.db, {
            passId: orderId,
            holderAccountId,
            date: validFrom,
          })
        )
      ).toMatchObject({ passId: orderId, holderAccountId });
    });

    test("does not replay an uncertain invitation with changed content", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(
        db,
        115_000,
        undefined,
        undefined,
        undefined,
        testEmailAddress("fingerprint-gift-recipient")
      );
      payment.rejectNextInvitation();
      await payment.pay();
      const { orderId } = payment;
      await db.pool.query(
        "update entry_pack_gift_invitations set delivery_fingerprint = $2 where order_id = $1",
        [orderId, "previous-template-fingerprint"]
      );
      const later = Temporal.Now.instant().add({ minutes: 20 });
      await payment.reconcile(later);
      expect(payment.invitations).toHaveLength(1);
      expect(payment.mail).toHaveLength(1);
      expect(
        await Effect.runPromise(
          readEntryPackGiftState(orderId).pipe(
            Effect.provide(db.layer),
            atInstant(later)
          )
        )
      ).toEqual({ invitation: "failed", claimed: false, canResend: true });
    });

    test("creates one pending order with an empty entry and evidence ledger", async () => {
      const db = requireTestDatabase(database);
      const orderId = orderIdSchema.make(crypto.randomUUID());
      const holderEmail = testEmailAddress("pass-holder");
      const begin = beginEntryPackPurchase({
        orderId,
        product: { kind: "entry-pack", size: 10, tier: "reserved-desk" },
        holderEmail,
        locale: "en-US",
      }).pipe(Effect.provide(Layer.merge(db.layer, purchaseServices)));

      const first = await Effect.runPromise(begin);
      const retry = await Effect.runPromise(begin);
      expect(retry).toEqual(first);
      expect(first).toMatchObject({
        id: orderId,
        buyerAccountId: accountId,
        status: "pending_payment",
        entryCount: 10,
      });
      expect(first.holderAccountId).not.toBe(accountId);
      const holder = await db.pool.query(
        'select login.email, login.email_verified, account.dotypos_customer_id from auth."user" login join customer_accounts account using (id) where login.id = $1',
        [first.holderAccountId]
      );
      expect(holder.rows).toEqual([
        {
          email: holderEmail,
          email_verified: false,
          dotypos_customer_id: null,
        },
      ]);
      const { rows } = await db.pool.query(
        "select kind, payment_state from orders where id = $1",
        [orderId]
      );
      expect(rows).toEqual([
        { kind: "pass-purchase", payment_state: "not_started" },
      ]);
      expect(
        (
          await db.pool.query(
            "select 1 from pass_entry_claims where pass_id = $1",
            [orderId]
          )
        ).rowCount
      ).toBe(0);

      expect(
        (
          await db.pool.query(
            "select 1 from legal_evidence_events where order_id = $1",
            [orderId]
          )
        ).rowCount
      ).toBe(0);
    });

    test("answers a gift to a new address sent twice at once with one order", async () => {
      const db = requireTestDatabase(database);
      const holderEmail = testEmailAddress("pass-holder-sent-twice");
      const begin = beginEntryPackPurchase({
        orderId: orderIdSchema.make(crypto.randomUUID()),
        product: { kind: "entry-pack", size: 10, tier: "reserved-desk" },
        holderEmail,
        locale: "en-US",
      }).pipe(Effect.provide(Layer.merge(db.layer, purchaseServices)));

      const [first, second] = await overlapNewLogins(db.pool, () =>
        Promise.all([Effect.runPromise(begin), Effect.runPromise(begin)])
      );

      expect(second).toEqual(first);
      const { rows } = await db.pool.query(
        `select id from auth."user" where email = $1`,
        [holderEmail]
      );
      expect(rows).toEqual([{ id: first.holderAccountId }]);
    });

    test("admission records the current terms and early-start consent", async () => {
      const db = requireTestDatabase(database);
      const payment = await integration(db, 2_000);
      await expect(
        payment.pay(undefined, { accepted: false })
      ).rejects.toMatchObject({
        reason: "consent-required",
      });
      await expect(
        payment.pay(undefined, { acceptedDocuments: [] })
      ).rejects.toMatchObject({
        reason: "terms-changed",
      });
      expect(await payment.evidenceCount()).toBe(0);
      expect(payment.providerOrders).toHaveLength(0);
      expect(await payment.pay()).toMatchObject({ status: "hosted" });
      const orderId = payment.orderId;
      const evidence = await db.pool.query(
        "select document_key, workspace_reservation_id, acknowledgements from legal_evidence_events where order_id = $1 order by document_key",
        [orderId]
      );
      expect(evidence.rows).toEqual([
        {
          document_key: "operatingRules",
          workspace_reservation_id: null,
          acknowledgements: {},
        },
        {
          document_key: "termsAndConditions",
          workspace_reservation_id: null,
          acknowledgements: {
            earlyPerformanceConsent: true,
            entryPackEarlyStartRequested: true,
          },
        },
      ]);
    });

    test("reuses one unverified holder across concurrent purchases with the same login email", async () => {
      const db = requireTestDatabase(database);
      const holderEmail = testEmailAddress("shared-pack-holder");
      const begin = (email: string) =>
        Effect.runPromise(
          beginEntryPackPurchase({
            orderId: orderIdSchema.make(crypto.randomUUID()),
            product: { kind: "entry-pack", size: 5, tier: "open-space" },
            locale: "en-US",
            holderEmail: email,
          }).pipe(Effect.provide(Layer.merge(db.layer, purchaseServices)))
        );
      const [first, second] = await Promise.all([
        begin(holderEmail),
        begin(holderEmail.toUpperCase()),
      ]);
      expect(second.holderAccountId).toBe(first.holderAccountId);
      const holder = await db.pool.query(
        'select email_verified from auth."user" where email = $1',
        [holderEmail]
      );
      expect(holder.rows).toEqual([{ email_verified: false }]);
    });

    test("voids unpaid packs and activates verified late payments just once", async () => {
      const db = requireTestDatabase(database);
      const orderId = orderIdSchema.make(crypto.randomUUID());
      const purchase = await Effect.runPromise(
        beginEntryPackPurchase({
          orderId,
          product: { kind: "entry-pack", size: 5, tier: "open-space" },
          locale: "en-US",
        }).pipe(Effect.provide(Layer.merge(db.layer, purchaseServices)))
      );
      expect(purchase.holderAccountId).toBe(accountId);
      const settle = settlePassPurchase(orderId).pipe(Effect.provide(db.layer));

      await db.pool.query(
        "update orders set payment_state = 'expired' where id = $1",
        [orderId]
      );
      await Effect.runPromise(settle);
      expect(
        (
          await db.pool.query(
            "select status from pass_purchases where id = $1",
            [orderId]
          )
        ).rows
      ).toEqual([{ status: "void" }]);

      await db.pool.query(
        "update orders set payment_state = 'paid', paid_at = now() where id = $1",
        [orderId]
      );
      expect(await Effect.runPromise(settle)).toMatchObject({
        id: orderId,
        status: "active",
      });
      expect(await Effect.runPromise(settle)).toBeUndefined();

      await db.pool.query(
        "update pass_purchases set status = 'withdrawn' where id = $1",
        [orderId]
      );
      expect(await Effect.runPromise(settle)).toBeUndefined();
      expect(
        (
          await db.pool.query(
            "select status from pass_purchases where id = $1",
            [orderId]
          )
        ).rows
      ).toEqual([{ status: "withdrawn" }]);
    });
  }
);
