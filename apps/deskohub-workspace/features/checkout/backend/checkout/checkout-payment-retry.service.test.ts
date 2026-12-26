import "@/shared/polyfills/temporal";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import {
  type ReservationBillingSelection,
  reservationBillingSelectionSchema,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { Effect, Layer, Schema } from "effect";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import {
  coworkAccountingDocumentSnapshotSchema,
  makeAccountingDocumentSnapshot,
} from "@/features/accounting/accounting-document-snapshot";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { getWorkspaceProductByTier } from "@/features/checkout/product-catalog";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import { calculateDiscounts } from "@/features/discounts/calculator";
import { CalendarDiscountProviderMock } from "@/features/discounts/calendar-discount-provider.service.mock";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import {
  canonicalPromotionCodeSchema,
  discountIdSchema,
} from "@/features/discounts/contracts";
import { CustomerDiscountProviderMock } from "@/features/discounts/customer-discount-provider.service.mock";
import { DiscountService } from "@/features/discounts/discount.service";
import { DiscountReleaseGateServiceMock } from "@/features/discounts/discount-release-gate.service.mock";
import { voucherIdSchema } from "@/features/discounts/persistence-contracts";
import { PromotionCodeProviderMock } from "@/features/discounts/promotion-code-provider.service.mock";
import type { DiscountCandidate } from "@/features/discounts/provider";
import { ReferralServiceMock } from "@/features/referrals/referral.service.mock";
import { getReferralBenefitIds } from "@/features/referrals/referral-benefits";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import {
  dotyposHoldFixture,
  payableReservationFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import { withCoworkProductFields } from "@/features/reservation/cowork-reservation-product";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { PaymentRetryHoldService } from "../holds/payment-retry-hold.service";
import { pendingNexiAttemptFixture } from "../holds/reservation-hold-cleanup.test-utils";
import { AttemptPromotionCodesRepository } from "../repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import {
  type PaymentAttempt,
  PaymentAttemptRepository,
} from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  CheckoutPaymentRetryService,
  type PaymentRetryPreparation,
} from "./checkout-payment-retry.service";
import { CheckoutPricingService } from "./checkout-pricing.service";
import {
  paymentPricingFrom,
  type RepricedPayment,
} from "./checkout-pricing.service.mock";
import { PayState } from "./pay-state";
import { getPayStateBinding } from "./pay-state-contract";
import {
  PaymentRetryProviderCheck,
  type PaymentRetryProviderState,
} from "./payment-retry-provider-check";
import { PaymentRetryUnavailableError } from "./payment-retry-unavailable";

import { latePaymentRecoveryFixture } from "./testing/checkout-payment-fixture";

const orderId = workspaceReservationIdSchema.make(
  "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5"
);
const dotyposReservationId = DotyposReservationIdSchema.make(
  "dotypos-reservation-id"
);
const dotyposCustomerId = DotyposCustomerIdSchema.make("dotypos-customer-id");
const retriedAttemptId = paymentAttemptIdSchema.make("retried-attempt-id");
const submittedCode = canonicalPromotionCodeSchema.make("SPRING");
const referralCode = canonicalPromotionCodeSchema.make("INVITE");
const submittedCodeDiscountId = discountIdSchema.make("code-discount");
const customerEmail = testEmailAddress("retry-customer");
const accountEmail = testEmailAddress("retry-account");
const now = Temporal.Now.instant();
const holdExpiresAt = now.add({ minutes: 10 });

const order = { entryTier: "open-space", coffee: true } as const;
const quote = buildCoworkReservationQuote(order);
const commitment = makeDiscountCommitment({
  product: { kind: "cowork", tier: order.entryTier },
  firstServiceDate: "2099-01-01",
  applications: [],
});

const snapshotFor = (input: {
  readonly date?: string;
  readonly deliveryEmail?: string;
  readonly billing?: ReservationBillingSelection;
  readonly quote?: typeof quote;
}) => {
  const snapshot = makeAccountingDocumentSnapshot({
    workspaceReservationId: orderId,
    dotyposReservationId,
    dotyposCustomerId,
    locale: "en-US",
    prepared: {
      kind: "cowork",
      reservation: Schema.decodeSync(normalizedCoworkReservationOrderSchema)({
        kind: "cowork",
        ...order,
        date: input.date ?? "2099-01-01",
        name: "Ada Lovelace",
        email: input.deliveryEmail ?? customerEmail,
        phone: "+420700000000",
        billing: input.billing ?? { purpose: "personal", invoice: "none" },
      }),
      quote: input.quote ?? quote,
    },
  });

  if (!Schema.is(coworkAccountingDocumentSnapshotSchema)(snapshot)) {
    throw new Error("Expected a cowork retry snapshot.");
  }
  return snapshot;
};

const row = (
  overrides: Partial<WorkspaceReservation> = {}
): WorkspaceReservation =>
  withCoworkProductFields({
    ...payableReservationFixture({
      id: orderId,
      dotyposReservationId,
      dotyposCustomerId,
      reservationDetails: { kind: "cowork", ...order },
      paymentState: "failed",
      activePaymentAttemptId: retriedAttemptId,
      reservationHoldExpiresAt: holdExpiresAt,
      locale: "en-US",
    }),
    ...overrides,
  });

const attempt = (overrides: Partial<PaymentAttempt> = {}): PaymentAttempt => ({
  ...pendingNexiAttemptFixture(orderId, retriedAttemptId, now),
  state: "failed",
  failureCode: "nexi_declined",
  amount: quote.payment.expectedPrice,
  ...overrides,
});

const pendingRecovery = latePaymentRecoveryFixture({
  paymentAttemptId: retriedAttemptId,
  workspaceReservationId: orderId,
  state: "pending",
  originalDotyposReservationId: dotyposReservationId,
  verifiedPaidAt: now,
});

type Harness = {
  readonly authorized?: boolean;
  readonly stored?: WorkspaceReservation;
  readonly current?: WorkspaceReservation | null;
  readonly newest?: PaymentAttempt | null;
  readonly recovery?: boolean;
  /** The order was payable by QR and card in one shared window. */
  readonly sharedPaymentWindow?: true;
  readonly snapshot?: ReturnType<typeof snapshotFor> | null;
  readonly provider?: PaymentRetryProviderState;
  readonly customer?: {
    readonly email?: string;
    readonly phone?: string | null;
  };
  /** The author's account links the order's own customer. */
  readonly accountOrder?: boolean;
  readonly hold?: Effect.Success<
    ReturnType<PaymentRetryHoldService["Service"]["secure"]>
  >;
  readonly enteredCode?: true;
  readonly withReferral?: boolean;
  readonly pricingLayer?: Layer.Layer<CheckoutPricingService>;
  readonly reprice?: (quote: RepricedPayment["quote"]) => RepricedPayment;
  /** The order's Dotypos reservation can't be read. */
  readonly dotyposUnreadable?: true;
  /** The bounds of the order's Dotypos reservation, over the hold fixture's. */
  readonly dotyposBounds?: {
    readonly startDate: string;
    readonly endDate: string;
  };
};

const runPrepare = (harness: Harness = {}) => {
  const stored = harness.stored ?? row();
  const secure = mock(() =>
    Effect.succeed(
      harness.hold ?? {
        kind: "kept" as const,
        reservation: { ...stored, activePaymentAttemptId: null },
      }
    )
  );
  const pricing = paymentPricingFrom((input) =>
    Effect.succeed(
      harness.reprice?.(input.quote) ?? {
        quote: input.quote,
        commitment,
      }
    )
  );
  const layer = CheckoutPaymentRetryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ReservationAuthorizationService, {
          authorize: () => Effect.succeed(harness.authorized ?? true),
        }),
        Layer.mock(ReservationInvitees, {
          findBookedPeople: () => Effect.succeedNone,
        }),
        Layer.mock(WorkspaceReservationRepository, {
          findById: () => Effect.succeed(stored),
          findCurrentByCheckoutSessionKey: () =>
            Effect.succeed(
              harness.current === undefined ? stored : harness.current
            ),
        }),
        Layer.mock(PaymentAttemptRepository, {
          findNewestForReservation: () =>
            Effect.succeed(
              harness.newest === undefined ? attempt() : harness.newest
            ),
        }),
        Layer.mock(LatePaymentRecoveryRepository, {
          findLatestByWorkspaceReservationId: () =>
            Effect.succeed(harness.recovery ? pendingRecovery : null),
        }),
        Layer.mock(QrPaymentRepository, {
          findPaymentWindow: () =>
            Effect.succeed(
              harness.sharedPaymentWindow
                ? {
                    orderId: standaloneReservationOrderId(orderId),
                    accountKey: "synthetic-account",
                    expiresAt: now,
                    cardAttemptId: retriedAttemptId,
                    qrAttemptId: null,
                  }
                : null
            ),
        }),
        Layer.mock(AccountingDocumentSnapshots, {
          find: () =>
            Effect.succeed(
              harness.snapshot === undefined
                ? snapshotFor({})
                : harness.snapshot
            ),
        }),
        Layer.mock(AttemptPromotionCodesRepository, {
          find: () =>
            Effect.succeed({
              ...(harness.enteredCode && {
                enteredCode: {
                  code: submittedCode,
                  discountId: submittedCodeDiscountId,
                },
              }),
              ...(harness.withReferral && { referralCode }),
            }),
        }),
        Layer.mock(CustomerAccountLinkRepository, {
          find: () =>
            Effect.succeed(
              harness.accountOrder ? stored.dotyposCustomerId : null
            ),
          findActivityState: () =>
            Effect.succeed({
              kind: "active",
              email: accountEmail,
              deletionRequestedAt: null,
            } as const),
        }),
        Layer.mock(DotyposService, {
          getCustomer: (id) =>
            Effect.succeedSome(
              dotyposCustomerFixture(id, {
                firstName: "Ada",
                lastName: "Lovelace",
                email: harness.customer?.email ?? customerEmail,
                phone:
                  harness.customer?.phone === undefined
                    ? "+420700000000"
                    : harness.customer.phone,
              })
            ),
          getReservationWithoutCustomer: (id) =>
            !harness.dotyposUnreadable
              ? Effect.succeed({
                  ...dotyposHoldFixture(id),
                  ...harness.dotyposBounds,
                })
              : Effect.fail(
                  new DotyposUnavailable({
                    operation: "getReservationWithoutCustomer",
                    request: "reservation.get",
                    reason: "transport",
                  })
                ),
        }),
        Layer.mock(PaymentRetryProviderCheck, {
          check: () => Effect.succeed(harness.provider ?? "ended_unpaid"),
        }),
        Layer.mock(PaymentRetryHoldService, { secure }),
        harness.pricingLayer ?? Layer.mock(CheckoutPricingService, pricing),
        TestSealedStateKeys
      )
    )
  );
  const result = CheckoutPaymentRetryService.pipe(
    Effect.flatMap((service) => service.prepare({ orderId, locale: "en-US" })),
    Effect.provide(layer),
    Effect.runPromise
  );
  return { result, secure };
};

const openReady = async (preparation: PaymentRetryPreparation) => {
  if (preparation.state !== "ready") {
    throw new Error(`expected a ready retry, got ${preparation.state}`);
  }
  return {
    preparation,
    state: await PayState.open(preparation.payState.freshPayStateToken).pipe(
      Effect.provide(TestSealedStateKeys),
      Effect.runPromise
    ),
  };
};

const quoteWithRetiredField = { ...quote, retiredField: true };

describe("CheckoutPaymentRetryService.prepare", () => {
  test("issues an order-bound Pay state on the secured hold, asking for the terms again", async () => {
    const { result, secure } = runPrepare();
    const { preparation, state } = await openReady(await result);

    expect(secure).toHaveBeenCalledTimes(1);
    expect(getPayStateBinding(state)).toEqual({
      kind: "order",
      retriedAttemptId,
    });
    expect(state.checkoutSessionId).toBeUndefined();
    expect(state.changedKeys).toBeUndefined();
    expect(state.orderId).toBe(orderId);
    expect(state.reservation).toMatchObject({
      kind: "cowork",
      date: "2099-01-01",
      name: "Ada Lovelace",
      email: customerEmail,
      billing: { purpose: "personal", invoice: "none" },
    });
    if (state.holdExpiresAt === undefined) {
      throw new Error("The retry Pay state must have a hold deadline.");
    }
    expect(Temporal.Instant.from(state.holdExpiresAt).epochMilliseconds).toBe(
      holdExpiresAt.epochMilliseconds
    );
    expect(preparation.checkout.changedKeys).toBeUndefined();
    expect(preparation.checkout.orderId).toBe(orderId);
  });

  test("tells the app when the order refuses saved cards, as an agent's booking does", async () => {
    const own = await openReady(await runPrepare().result);
    const agents = await openReady(
      await runPrepare({
        stored: row({
          agentClientId: customerAgentClientIdSchema.make(
            "https://agent.example/client"
          ),
        }),
      }).result
    );

    expect(own.preparation.details.savedCardsUnavailable).toBeUndefined();
    expect(agents.preparation.details.savedCardsUnavailable).toBe(true);
  });

  test("asks to accept a price that changed since the ended payment", async () => {
    const { result } = runPrepare({
      reprice: (signed) => ({
        quote: {
          ...signed,
          fingerprint: "repriced",
          payment: {
            ...signed.payment,
            expectedPrice: {
              ...signed.payment.expectedPrice,
              value: signed.payment.expectedPrice.value + 1000,
            },
          },
        },
        commitment,
      }),
    });
    const { preparation, state } = await openReady(await result);

    expect(state.changedKeys).toBeDefined();
    expect(preparation.checkout.changedKeys).toBeDefined();
    expect(getPayStateBinding(state)?.kind).toBe("order");
  });

  test.each([
    {
      name: "keeps a valid entered code",
      unavailable: false,
      withReferral: false,
      baseChanged: false,
    },
    {
      name: "keeps a voucher stacked with a referral",
      unavailable: false,
      withReferral: true,
      baseChanged: false,
    },
    {
      name: "drops an unavailable code and asks for price review",
      unavailable: true,
      withReferral: false,
      baseChanged: false,
    },
    {
      name: "keeps a valid code and asks for review after a base price change",
      unavailable: false,
      withReferral: false,
      baseChanged: true,
    },
  ])("$name", async ({ unavailable, withReferral, baseChanged }) => {
    const { price } = getWorkspaceProductByTier(order.entryTier);
    const voucherAmount = { ...price, value: 1000 };
    const promotion: DiscountCandidate = {
      discount: {
        id: submittedCodeDiscountId,
        label: "Spring",
        adjustment: withReferral
          ? { kind: "fixed", amount: voucherAmount }
          : { kind: "percentage", basisPoints: 1000 },
      },
      provenance: { providerNamespace: "code", providerReference: "spring" },
      ...(withReferral && {
        claim: {
          kind: "voucher" as const,
          voucherId: voucherIdSchema.make("spring-voucher"),
          availableAmount: voucherAmount,
          dotyposCustomerId,
        },
      }),
    };
    const invitation: DiscountCandidate = {
      discount: {
        id: getReferralBenefitIds(dotyposCustomerId).invitation,
        label: "Invitation",
        adjustment: { kind: "percentage", basisPoints: 1000 },
      },
      provenance: {
        providerNamespace: "referral-invitation",
        providerReference: "invite",
      },
    };
    const originalBasePrice = baseChanged
      ? { ...price, value: price.value + 1000 }
      : price;
    const originalPricing = await Effect.runPromise(
      calculateDiscounts({
        product: { kind: "cowork", tier: order.entryTier },
        discountableSubtotal: originalBasePrice,
        candidates: withReferral ? [invitation, promotion] : [promotion],
      })
    );
    const priced = buildCoworkReservationQuote(order, {
      discountQuote: originalPricing.quote,
    });
    const [desk, ...addons] = priced.items;
    const previousQuote = {
      ...priced,
      items: [{ ...desk, amount: originalBasePrice }, ...addons] as const,
      payment: {
        ...priced.payment,
        undiscountedPrice: {
          ...priced.payment.undiscountedPrice,
          value:
            priced.payment.undiscountedPrice.value -
            price.value +
            originalBasePrice.value,
        },
      },
    };
    const failedQuote = {
      ...previousQuote,
      fingerprint: getReservationQuoteFingerprint(
        { kind: "cowork", ...order },
        previousQuote
      ),
    };
    const pricingLayer = CheckoutPricingService.Default.pipe(
      Layer.provide(DiscountService.Default),
      Layer.provide(
        Layer.mergeAll(
          CalendarDiscountProviderMock(),
          CustomerDiscountProviderMock(),
          DiscountReleaseGateServiceMock({
            evaluate: () =>
              Effect.succeed({
                calendarSales: false,
                customerDiscounts: false,
                discountCodes: true,
              }),
          }),
          PromotionCodeProviderMock({
            revalidate: (input) =>
              Effect.succeed(
                !unavailable && input.submittedCode === submittedCode
                  ? [promotion]
                  : []
              ),
          }),
          ReferralServiceMock({
            resolveInvitationCandidate: (input) =>
              Effect.succeed(
                input.referralCode === referralCode ? invitation : undefined
              ),
          })
        )
      )
    );

    const { result } = runPrepare({
      enteredCode: true,
      withReferral,
      snapshot: snapshotFor({ quote: failedQuote }),
      pricingLayer,
    });
    const { state, preparation } = await openReady(await result);

    expect(state.submittedCode).toBe(unavailable ? undefined : submittedCode);
    expect(state.submittedCodeDiscountId).toBe(
      unavailable ? undefined : submittedCodeDiscountId
    );
    expect(state.referralCode).toBe(withReferral ? referralCode : undefined);
    expect(
      state.quote.payment.discounts.map(({ discount }) => discount.id)
    ).toEqual([
      ...(withReferral ? [invitation.discount.id] : []),
      ...(unavailable ? [] : [submittedCodeDiscountId]),
    ]);
    expect(preparation.checkout.changedKeys).toEqual(state.changedKeys);
    if (unavailable || baseChanged) {
      expect(state.changedKeys?.itemKeys.length).toBeGreaterThan(0);
      expect(state.acceptedTotal).not.toEqual(
        failedQuote.payment.expectedPrice
      );
    } else {
      expect(state.changedKeys).toBeUndefined();
      expect(state.acceptedTotal).toEqual(failedQuote.payment.expectedPrice);
    }
  });

  test("books an account's own order with the account's login email", async () => {
    const { result } = runPrepare({
      accountOrder: true,
      customer: { email: testEmailAddress("dotypos-record") },
      snapshot: snapshotFor({ deliveryEmail: accountEmail }),
    });
    const { preparation, state } = await openReady(await result);

    expect(state.reservation.email).toBe(accountEmail);
    expect(preparation.details).toEqual({
      bookingFor: "self",
      contact: { name: "Ada Lovelace", email: accountEmail },
      billing: { purpose: "personal", invoice: "none" },
    });
  });

  test("keeps the details of an order booked for someone else, invoiced to a company", async () => {
    const billing = Schema.decodeSync(reservationBillingSelectionSchema)({
      purpose: "business",
      invoice: "required",
      buyer: {
        kind: "business",
        legalName: "Analytical Engines s.r.o.",
        companyId: "27074358",
        vatId: "CZ27074358",
        address: {
          line1: "Na Pankráci 1",
          city: "Praha",
          postalCode: "140 00",
          country: "CZ",
        },
      },
    });
    const { result } = runPrepare({ snapshot: snapshotFor({ billing }) });
    const { preparation, state } = await openReady(await result);

    expect(preparation.details).toEqual({
      bookingFor: "someone-else",
      contact: { name: "Ada Lovelace", email: customerEmail },
      billing,
    });
    expect(state.reservation.billing).toEqual(billing);
  });

  test.each<[string, Harness, PaymentRetryPreparation]>([
    [
      "an order the visitor may not see",
      { authorized: false },
      { state: "not_found" },
    ],
    [
      "a paid order",
      { stored: row({ paymentState: "paid", paidAt: now }) },
      { state: "not_retryable", reason: "paid" },
    ],
    [
      "an order whose late payment is being recovered",
      { recovery: true },
      { state: "not_retryable", reason: "late_payment" },
    ],
    [
      "an order whose payment is still under way",
      {
        stored: row({ paymentState: "pending" }),
        newest: attempt({ state: "pending", failureCode: null }),
      },
      { state: "not_retryable", reason: "payment_in_progress" },
    ],
    [
      "an order whose active attempt isn't its newest",
      { newest: attempt({ id: paymentAttemptIdSchema.make("other-attempt") }) },
      { state: "not_retryable", reason: "needs_review" },
    ],
    [
      "an order a newer submission replaced",
      { current: row({ id: workspaceReservationIdSchema.make("newer") }) },
      { state: "not_retryable", reason: "superseded" },
    ],
    [
      "an order without the accepted snapshot",
      { snapshot: null },
      { state: "not_retryable", reason: "details_unavailable" },
    ],
    [
      "an order whose stored quote no longer decodes as a Pay state's",
      {
        snapshot: {
          ...snapshotFor({}),
          quote: quoteWithRetiredField,
        },
      },
      { state: "not_retryable", reason: "details_unavailable" },
    ],
    [
      "a reservation that has ended",
      { snapshot: snapshotFor({ date: "2020-01-01" }) },
      { state: "not_retryable", reason: "reservation_ended" },
    ],
    [
      "a contact whose email isn't the one the order's documents go to",
      { customer: { email: testEmailAddress("someone-else") } },
      { state: "not_retryable", reason: "details_unavailable" },
    ],
    [
      "a contact without a phone",
      { customer: { phone: null } },
      { state: "not_retryable", reason: "details_unavailable" },
    ],
    [
      "an attempt without a provider order",
      { provider: "no_provider_order" },
      { state: "not_retryable", reason: "needs_review" },
    ],
    [
      "a hold refused though the order's records still allow a retry",
      { hold: { kind: "refused", reason: "not_retryable" } },
      { state: "not_retryable", reason: "needs_review" },
    ],
    [
      "a hold Dotypos keeps for an operator",
      { hold: { kind: "refused", reason: "release_refused" } },
      { state: "not_retryable", reason: "needs_review" },
    ],
    [
      "a spot taken after the hold was released",
      { hold: { kind: "spot_unavailable" } },
      { state: "spot_unavailable" },
    ],
  ])("refuses %s", async (_name, harness, expected) => {
    const { result } = runPrepare(harness);

    expect(await result).toEqual(expected);
  });

  test("never touches the hold of an order whose shared QR payment window admits no retry", async () => {
    const { result, secure } = runPrepare({ sharedPaymentWindow: true });

    expect(await result).toEqual({
      state: "not_retryable",
      reason: "details_unavailable",
    });
    expect(secure).not.toHaveBeenCalled();
  });

  test("never touches the hold while the provider shows money may still move", async () => {
    const { result, secure } = runPrepare({ provider: "may_settle" });

    expect(await result).toEqual({ state: "payment_settling" });
    expect(secure).not.toHaveBeenCalled();
  });

  test("never secures a hold for an order it can't rebuild", async () => {
    const { result, secure } = runPrepare({ customer: { phone: null } });

    await result;
    expect(secure).not.toHaveBeenCalled();
  });

  test("books an overnight Reserved Desk again as an overnight stay", async () => {
    const { result, secure } = runPrepare({
      stored: row({
        reservationDetails: {
          kind: "cowork",
          entryTier: "reserved-desk",
          coffee: true,
        },
      }),
      // Prague winter time (UTC+1): noon on 2099-01-01 to noon on 2099-01-02.
      dotyposBounds: {
        startDate: "2099-01-01T11:00:00Z",
        endDate: "2099-01-02T11:00:00Z",
      },
    });
    const { state } = await openReady(await result);

    expect(secure).toHaveBeenCalledWith(
      expect.objectContaining({
        recreated: expect.objectContaining({
          reservation: expect.objectContaining({ stay: "overnight" }),
        }),
      })
    );
    expect(state.reservation).toMatchObject({
      entryTier: "reserved-desk",
      stay: "overnight",
    });
  });

  test("fails as unavailable, to ask again, while the order's Dotypos reservation can't be read", async () => {
    const { result, secure } = runPrepare({
      stored: row({
        reservationDetails: {
          kind: "cowork",
          entryTier: "reserved-desk",
          coffee: true,
        },
      }),
      dotyposUnreadable: true,
    });

    await expect(result).rejects.toBeInstanceOf(PaymentRetryUnavailableError);
    expect(secure).not.toHaveBeenCalled();
  });

  test("fails as unavailable, to ask again, while another run releases the hold", async () => {
    const { result } = runPrepare({
      hold: { kind: "refused", reason: "release_in_progress" },
    });

    await expect(result).rejects.toBeInstanceOf(PaymentRetryUnavailableError);
  });
});
