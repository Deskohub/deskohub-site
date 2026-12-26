import { DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import "@/shared/polyfills/temporal";

import { describe, expect, mock, test } from "bun:test";
import { capturedCloudLog } from "@deskohub/workspace-backend/shared/testing/cloud-log-fixtures";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { Effect, Layer, Schema } from "effect";
import { SqlError } from "effect/sql";
import type { DatabaseQueryError } from "@/db/sql-constraint";
import {
  checkoutSessionIdSchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import type { WorkspaceProductIdentity } from "@/features/checkout/product-identity";
import {
  buildCoworkReservationQuote,
  type CoworkReservationQuote,
} from "@/features/checkout/reservation-quote-cowork";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import type { MeetingRoomReservationQuote } from "@/features/checkout/reservation-quote-meeting-room";
import { getMeetingRoomReservationQuote } from "@/features/checkout/reservation-quote-meeting-room";
import {
  buildOfficeReservationQuote,
  type OfficeReservationQuote,
} from "@/features/checkout/reservation-quote-office";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import type {
  AppliedDiscount,
  CanonicalPromotionCode,
  DiscountQuote,
} from "@/features/discounts/contracts";
import {
  canonicalPromotionCodeSchema,
  discountIdSchema,
} from "@/features/discounts/contracts";
import {
  DiscountAffirmationUnavailableError,
  DiscountProviderError,
} from "@/features/discounts/errors";
import { promotionCodeIdSchema } from "@/features/discounts/persistence-contracts";
import type { DiscountCandidate } from "@/features/discounts/provider";
import type { Locale } from "@/features/i18n";
import { ReferralService } from "@/features/referrals";
import {
  type CheckoutReferralEvaluation,
  type ReferralCodeKind,
  ReferralError,
  type ReferralOutage,
} from "@/features/referrals/contracts";
import { getReferralBenefitIds } from "@/features/referrals/referral-benefits";
import { calculateReferrerDiscountAmount } from "@/features/referrals/referrer-discount";
import { payableReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { withCoworkProductFields } from "@/features/reservation/cowork-reservation-product";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import {
  getStoredWorkspaceReservationDetails,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { type Instant, instantStringSchema } from "@/shared/utils/temporal";
import {
  CheckoutPricingService,
  type PaymentPriceAffirmationInput,
} from "./checkout-pricing.service";
import {
  paymentPricingFrom,
  type RepricedPayment,
} from "./checkout-pricing.service.mock";
import {
  type CheckoutReferralResult,
  CheckoutReferralService,
} from "./checkout-referral.service";
import { CheckoutUnavailableError } from "./checkout-unavailable";
import type { SignedPayState } from "./pay-state";
import type { PayStateSubmittedCodeMetadata } from "./pay-state-contract";
import { PayableCheckoutMock } from "./payable-checkout.service.mock";

mock.module("server-only", () => ({}));

const { buildSignedPayState, PayState, payStateTokenQueryParam, sealPayState } =
  await import("./pay-state");
const { withoutPayStateHoldExpiry } = await import(
  "./signed-pay-state.test-utils"
);

const money = (value: number) => ({
  value,
  exponent: 2,
  currency: "CZK",
});

const referralCode = Schema.decodeSync(ReferralCode)("RFL12345");
const registryOutage = new SqlError.SqlError({
  reason: new SqlError.UnknownError({
    cause: new Error("synthetic connection refused"),
    message: "synthetic connection refused",
    operation: "query",
  }),
});
const eligible: CheckoutReferralEvaluation = {
  kind: "eligible",
  code: referralCode,
};
const dotyposCustomerId = dotyposCustomerIdSchema.make(
  "checkout-referral-service-test-customer"
);
const coworkProduct: WorkspaceProductIdentity = {
  kind: "cowork",
  tier: "reserved-desk",
};
const referrerDotyposCustomerId = dotyposCustomerIdSchema.make(
  "checkout-referral-service-test-referrer"
);
const promotionCodeId = promotionCodeIdSchema.make(
  "checkout-referral-service-test-code"
);
const invitationDiscountId =
  getReferralBenefitIds(dotyposCustomerId).invitation;
const referrerDiscountId = getReferralBenefitIds(dotyposCustomerId).referrer;
const ordinaryDiscountId = discountIdSchema.make(
  "checkout-referral-service-test-ordinary-code"
);
const payStateBookedAt = instantStringSchema.make("2026-06-01T09:58:00.000Z");
/** The hold deadline test Pay states sign. */
const payStateHoldExpiresAt = instantStringSchema.make(
  "2099-06-01T10:08:00.000Z"
);
/** The deadline the payable reservation stores, apart from the signed one. */
const storedHoldExpiresAt = instantStringSchema.make(
  "2099-06-01T10:09:00.000Z"
);

const reservation = Schema.decodeUnknownSync(
  normalizedCoworkReservationOrderSchema
)({
  kind: "cowork",
  entryTier: "reserved-desk",
  date: "2099-06-20",
  coffee: true,
  monitorOption: "2x27-qhd",
  name: "Referral Checkout Test",
  email: testEmailAddress("referral-checkout-test"),
  phone: "+420 777 000 000",
});

const meetingRoomReservation = normalizedMeetingRoomReservationOrderSchema.make(
  {
    kind: "meeting-room",
    duration: { unit: "hour", amount: 4 },
    reservationDate: "2099-06-20",
    startsAt: "2099-06-20T08:00:00Z",
    endsAt: "2099-06-20T12:00:00Z",
    name: "Referral Checkout Test",
    email: testEmailAddress("referral-checkout-test"),
    phone: "+420 777 000 000",
  }
);

const officeReservation = normalizedOfficeReservationOrderSchema.make({
  kind: "office",
  startsOn: "2099-06-20",
  endsOn: "2099-06-20",
  seats: 3,
  name: "Referral Checkout Test",
  email: testEmailAddress("referral-checkout-test"),
  phone: "+420 777 000 000",
});

const buildMeetingRoomQuote = (
  reservation: typeof meetingRoomReservation,
  discountQuote?: DiscountQuote
) =>
  Effect.gen(function* () {
    const quote = yield* getMeetingRoomReservationQuote(
      reservation,
      discountQuote === undefined ? {} : { discountQuote }
    );
    return {
      ...quote,
      fingerprint: getReservationQuoteFingerprint(reservation, quote),
    };
  });

const makeDiscountQuote = (
  product: WorkspaceProductIdentity,
  baseSubtotal: ReturnType<typeof money>,
  discounts: readonly AppliedDiscount[]
): DiscountQuote => {
  const totalDiscount = discounts.reduce(
    (value, discount) => value + discount.amount.value,
    0
  );
  return {
    product,
    discountableSubtotal: baseSubtotal,
    discounts,
    totalDiscount: money(totalDiscount),
    discountedSubtotal: money(baseSubtotal.value - totalDiscount),
  };
};

const makeInvitation = (subtotalBefore: ReturnType<typeof money>) => {
  const amount = Number(
    (BigInt(subtotalBefore.value) * 1_500n + 5_000n) / 10_000n
  );
  return {
    discount: {
      id: invitationDiscountId,
      label: "Invitation discount 15%",
      adjustment: { kind: "percentage" as const, basisPoints: 1_500 },
    },
    subtotalBefore,
    amount: money(amount),
    subtotalAfter: money(subtotalBefore.value - amount),
  } satisfies AppliedDiscount;
};

const makeReferrer = (subtotalBefore: ReturnType<typeof money>) => {
  const amount = calculateReferrerDiscountAmount({
    eligibleInviteeCount: 1,
    remainingSubtotal: subtotalBefore,
  });
  return {
    discount: {
      id: referrerDiscountId,
      label: "Referral discount (1 eligible people)",
      adjustment: { kind: "fixed" as const, amount },
    },
    subtotalBefore,
    amount,
    subtotalAfter: money(subtotalBefore.value - amount.value),
  } satisfies AppliedDiscount;
};

const makeOrdinaryDiscount = (input: {
  readonly subtotalBefore: ReturnType<typeof money>;
  readonly amount: number;
}): AppliedDiscount => ({
  discount: {
    id: ordinaryDiscountId,
    label: "SUMMER10",
    adjustment: { kind: "fixed", amount: money(input.amount) },
  },
  subtotalBefore: input.subtotalBefore,
  amount: money(input.amount),
  subtotalAfter: money(input.subtotalBefore.value - input.amount),
});

const getCandidate = (application: AppliedDiscount): DiscountCandidate => {
  if (application.discount.id === invitationDiscountId) {
    return {
      discount: application.discount,
      provenance: {
        providerNamespace: "referral-invitation",
        providerReference: promotionCodeId,
        details: {
          referralInvitation: {
            invitedDotyposCustomerId: dotyposCustomerId,
            referrerDotyposCustomerId,
            promotionCodeId,
          },
        },
      },
    };
  }
  if (application.discount.id === referrerDiscountId) {
    return {
      discount: application.discount,
      provenance: {
        providerNamespace: "referral-referrer",
        providerReference: dotyposCustomerId,
        details: {
          referralReferrer: {
            referrerDotyposCustomerId: dotyposCustomerId,
            eligibleInviteeCount: 1,
            discountPercentage: "5",
          },
        },
      },
    };
  }
  return {
    discount: application.discount,
    provenance: {
      providerNamespace: "discount-code",
      providerReference: "ordinary-code-id",
    },
  };
};

const makeCommitment = (
  product: WorkspaceProductIdentity,
  applications: readonly AppliedDiscount[]
) =>
  makeDiscountCommitment({
    product,
    firstServiceDate: "2099-06-20",
    applications: applications.map((application) => ({
      application,
      candidate: getCandidate(application),
    })),
  });

type TestPayStateInput = {
  readonly bookedAt: Instant;
} & (
  | {
      readonly reservation: typeof reservation;
      readonly quote: CoworkReservationQuote;
    }
  | {
      readonly reservation: typeof meetingRoomReservation;
      readonly quote: MeetingRoomReservationQuote;
    }
  | {
      readonly reservation: typeof officeReservation;
      readonly quote: OfficeReservationQuote;
    }
);

const tokenFor = (
  input: TestPayStateInput &
    PayStateSubmittedCodeMetadata & {
      readonly requestedDiscountCode?: CanonicalPromotionCode;
    },
  adjustState: (state: SignedPayState) => SignedPayState = (state) => state,
  options: { readonly issuedAt?: Temporal.Instant } = {}
) =>
  Effect.runSync(
    Effect.gen(function* () {
      const state = yield* buildSignedPayState(
        {
          locale: "en-US",
          holdExpiresAt: payStateHoldExpiresAt,
          ...input,
          orderId: workspaceReservationIdSchema.make(
            "checkout-referral-service-test-reservation"
          ),
          checkoutSessionId: checkoutSessionIdSchema.make(
            "checkout-referral-service-test-session"
          ),
          ttlMilliseconds: 10 * 60 * 1000,
        },
        options
      );
      return yield* sealPayState(adjustState(state));
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

const tokenForOrder = (input: TestPayStateInput, orderId: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const state = yield* buildSignedPayState({
        locale: "en-US",
        holdExpiresAt: payStateHoldExpiresAt,
        ...input,
        orderId: workspaceReservationIdSchema.make(orderId),
        checkoutSessionId: checkoutSessionIdSchema.make(
          "checkout-referral-service-test-session"
        ),
        ttlMilliseconds: 10 * 60 * 1000,
      });
      return yield* sealPayState(state);
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

const makeServiceLayer = (input: {
  readonly affirmation: RepricedPayment;
  readonly evaluateCheckoutReferral: (input: {
    readonly code: unknown;
    readonly dotyposCustomerId: typeof dotyposCustomerId;
  }) => Effect.Effect<
    CheckoutReferralEvaluation,
    ReferralError | ReferralOutage
  >;
  readonly payableReservationCustomerId?: typeof dotyposCustomerId;
  readonly onPricingAffirmation?: (input: PaymentPriceAffirmationInput) => void;
  readonly pricingFailure?:
    | DiscountAffirmationUnavailableError
    | DiscountProviderError;
  readonly codeKind?: ReferralCodeKind;
  /** The code-kind lookup fails, as when the referral registry is down. */
  readonly codeKindFailure?: DatabaseQueryError;
  readonly checkoutUnavailable?: CheckoutUnavailableError;
  /** The payment attempt every payable-checkout confirmation reports. */
  readonly activePaymentAttemptId?: PaymentAttemptId;
  /** The payment attempt reads after the first report, once pricing ran. */
  readonly activePaymentAttemptIdAfterPricing?: PaymentAttemptId;
  readonly onPayableReservationRead?: () => void;
}) => {
  let payableReservationReadCount = 0;
  const pricing = paymentPricingFrom(() =>
    input.pricingFailure === undefined
      ? Effect.succeed(input.affirmation)
      : Effect.fail(input.pricingFailure)
  );
  const dependencies = Layer.mergeAll(
    Layer.mock(ReferralService, {
      lookupCodeKind: () =>
        input.codeKindFailure === undefined
          ? Effect.succeed(input.codeKind ?? { kind: "referral" })
          : Effect.fail(input.codeKindFailure),
      evaluateCheckoutReferral: input.evaluateCheckoutReferral,
    }),
    Layer.mock(CheckoutPricingService, {
      ...pricing,
      affirmForPayment: (affirmationInput) =>
        Effect.suspend(() => {
          input.onPricingAffirmation?.(affirmationInput);
          return pricing.affirmForPayment(affirmationInput);
        }),
    }),
    PayableCheckoutMock((state) =>
      Effect.suspend(() => {
        payableReservationReadCount += 1;
        input.onPayableReservationRead?.();
        if (input.checkoutUnavailable !== undefined) {
          return Effect.fail(input.checkoutUnavailable);
        }
        const activePaymentAttemptId =
          payableReservationReadCount > 1
            ? (input.activePaymentAttemptIdAfterPricing ??
              input.activePaymentAttemptId)
            : input.activePaymentAttemptId;
        return Effect.succeed(
          withCoworkProductFields(
            payableReservationFixture({
              id: state.orderId,
              locale: state.locale,
              reservationDetails: getStoredWorkspaceReservationDetails(
                state.reservation
              ),
              dotyposCustomerId:
                input.payableReservationCustomerId ?? dotyposCustomerId,
              activePaymentAttemptId: activePaymentAttemptId ?? null,
              // Admitting an attempt makes the order's payment pending.
              paymentState:
                activePaymentAttemptId === undefined
                  ? "not_started"
                  : "pending",
              reservationHoldExpiresAt:
                Temporal.Instant.from(storedHoldExpiresAt),
            })
          )
        );
      })
    ).pipe(Layer.provide(TestSealedStateKeys))
  );
  return CheckoutReferralService.Default.pipe(
    Layer.provide(Layer.merge(dependencies, TestSealedStateKeys))
  );
};

const runAcceptCode = (
  layer: ReturnType<typeof makeServiceLayer>,
  payStateToken: string,
  locale: Locale = "en-US"
) =>
  Effect.gen(function* () {
    const service = yield* CheckoutReferralService;
    return yield* service.acceptCode({
      code: "RFL12345",
      payStateToken,
      locale,
    });
  }).pipe(Effect.provide(layer));

const openFreshPayState = (result: CheckoutReferralResult) => {
  if (!("freshPayUrl" in result) || !result.freshPayUrl) {
    throw new Error("Expected refreshed Pay URL");
  }
  const token = new URL(
    result.freshPayUrl,
    "https://deskohub.test"
  ).searchParams.get(payStateTokenQueryParam);
  if (!token) throw new Error("Expected refreshed Pay-state token");
  return Effect.runSync(
    PayState.open(token).pipe(Effect.provide(TestSealedStateKeys))
  );
};

const expectAcceptedThenIdempotentRetry = async (input: {
  readonly payStateToken: string;
  readonly affirmation: RepricedPayment;
  readonly family: "cowork" | "meeting-room" | "office";
}) => {
  let acceptanceCount = 0;
  const affirmationInputs: PaymentPriceAffirmationInput[] = [];
  const layer = makeServiceLayer({
    affirmation: input.affirmation,
    onPricingAffirmation: (affirmationInput) =>
      affirmationInputs.push(affirmationInput),
    // The second application finds the customer already attributed to the
    // same referrer, as after a paid order.
    evaluateCheckoutReferral: () =>
      Effect.sync(() => {
        acceptanceCount += 1;
        return acceptanceCount === 1
          ? eligible
          : ({ kind: "already_accepted" } as const);
      }),
  });

  const checkFreshUrl = async (
    result: CheckoutReferralResult,
    expectedStatus: "accepted" | "already_accepted"
  ) => {
    expect(result.status).toBe(expectedStatus);
    if (!("freshPayUrl" in result) || !result.freshPayUrl) {
      throw new Error("Expected refreshed Pay URL");
    }
    const token = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    if (!token) throw new Error("Expected refreshed Pay-state token");
    const state = Effect.runSync(
      PayState.open(token).pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(state.changedKeys).toBeUndefined();
    expect(state.submittedCode).toBeUndefined();
    expect(state.reservation.kind).toBe(input.family);
    expect(state.bookedAt).toBe(payStateBookedAt);
    expect(state.referralCode).toBe(
      expectedStatus === "accepted"
        ? canonicalPromotionCodeSchema.make(referralCode)
        : undefined
    );
    expect(PayState.summary(state).total).toEqual(
      input.affirmation.quote.payment.expectedPrice
    );
    expect(
      state.quote.payment.discounts.some(
        ({ discount }) => discount.id === invitationDiscountId
      )
    ).toBe(true);
  };

  const firstResult = await Effect.runPromise(
    runAcceptCode(layer, input.payStateToken)
  );
  expect(affirmationInputs[0]?.bookedAt).toEqual(
    Temporal.Instant.from(payStateBookedAt)
  );
  expect(affirmationInputs[0]?.referralCode).toBe(
    canonicalPromotionCodeSchema.make(referralCode)
  );
  await checkFreshUrl(firstResult, "accepted");

  const retryResult = await Effect.runPromise(
    runAcceptCode(layer, input.payStateToken)
  );
  expect(affirmationInputs[1]?.bookedAt).toEqual(
    Temporal.Instant.from(payStateBookedAt)
  );
  await checkFreshUrl(retryResult, "already_accepted");
  expect(affirmationInputs).toHaveLength(2);
  expect(acceptanceCount).toBe(2);
};

describe("CheckoutReferralService", () => {
  test("accepts then idempotently retries an old token with a fresh invitation quote", async () => {
    const undiscountedQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation)
    );
    const productSubtotal = undiscountedQuote.items[0].amount;
    const previousReferrer = makeReferrer(productSubtotal);
    const previousQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(coworkProduct, productSubtotal, [
          previousReferrer,
        ]),
      })
    );
    const invitation = makeInvitation(productSubtotal);
    const currentReferrer = makeReferrer(invitation.subtotalAfter);
    const freshApplications = [invitation, currentReferrer] as const;
    const freshQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(
          coworkProduct,
          productSubtotal,
          freshApplications
        ),
      })
    );
    await expectAcceptedThenIdempotentRetry({
      payStateToken: tokenFor({
        reservation,
        quote: previousQuote,
        bookedAt: payStateBookedAt,
      }),
      affirmation: {
        quote: freshQuote,
        commitment: makeCommitment(coworkProduct, freshApplications),
      },
      family: "cowork",
    });
  });

  test("puts the validated signed order ID on the fresh Pay path", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    const signedOrderId = `signed-referral-order-${crypto.randomUUID()}`;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      evaluateCheckoutReferral: () => Effect.succeed(eligible),
    });
    const payStateToken = tokenForOrder(
      { reservation, quote, bookedAt: payStateBookedAt },
      signedOrderId
    );
    const originalState = Effect.runSync(
      PayState.open(payStateToken).pipe(Effect.provide(TestSealedStateKeys))
    );
    const result = await Effect.runPromise(runAcceptCode(layer, payStateToken));

    expect(result.status).toBe("accepted");
    if (!("freshPayUrl" in result) || !result.freshPayUrl) {
      throw new Error("Expected refreshed Pay URL");
    }
    const freshUrl = new URL(result.freshPayUrl, "https://deskohub.test");
    expect(freshUrl.searchParams.get("orderId")).toBe(originalState.orderId);
    const freshToken = freshUrl.searchParams.get(payStateTokenQueryParam);
    if (!freshToken) throw new Error("Expected fresh signed Pay state");
    const freshState = Effect.runSync(
      PayState.open(freshToken).pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.orderId).toBe(originalState.orderId);
    expect(freshState.changedKeys).toBeUndefined();
    expect(freshState.reservation.kind).toBe("cowork");
    expect(freshUrl.searchParams.has("referralApplied")).toBe(false);
  });

  test("accepts and retries referral pricing from a meeting-room signed state", async () => {
    const product: WorkspaceProductIdentity = {
      kind: "meeting-room",
      duration: meetingRoomReservation.duration,
    };
    const undiscountedQuote = Effect.runSync(
      buildMeetingRoomQuote(meetingRoomReservation)
    );
    const productSubtotal = undiscountedQuote.items[0].amount;
    const previousReferrer = makeReferrer(productSubtotal);
    const previousQuote = Effect.runSync(
      buildMeetingRoomQuote(
        meetingRoomReservation,
        makeDiscountQuote(product, productSubtotal, [previousReferrer])
      )
    );
    const invitation = makeInvitation(productSubtotal);
    const currentReferrer = makeReferrer(invitation.subtotalAfter);
    const freshApplications = [invitation, currentReferrer] as const;
    const freshQuote = Effect.runSync(
      buildMeetingRoomQuote(
        meetingRoomReservation,
        makeDiscountQuote(product, productSubtotal, freshApplications)
      )
    );

    await expectAcceptedThenIdempotentRetry({
      payStateToken: tokenFor({
        reservation: meetingRoomReservation,
        quote: previousQuote,
        bookedAt: payStateBookedAt,
      }),
      affirmation: {
        quote: freshQuote,
        commitment: makeCommitment(product, freshApplications),
      },
      family: "meeting-room",
    });
  });

  test("accepts and retries referral pricing from an office signed state", async () => {
    const undiscountedQuote = Effect.runSync(
      buildOfficeReservationQuote(officeReservation)
    );
    const productSubtotal = undiscountedQuote.items[0].amount;
    const product: WorkspaceProductIdentity = {
      kind: "office",
      dayCount: undiscountedQuote.items[0].dayCount,
      seats: undiscountedQuote.items[0].seats,
    };
    const previousReferrer = makeReferrer(productSubtotal);
    const previousQuote = Effect.runSync(
      buildOfficeReservationQuote(officeReservation, {
        discountQuote: makeDiscountQuote(product, productSubtotal, [
          previousReferrer,
        ]),
      })
    );
    const invitation = makeInvitation(productSubtotal);
    const currentReferrer = makeReferrer(invitation.subtotalAfter);
    const freshApplications = [invitation, currentReferrer] as const;
    const freshQuote = Effect.runSync(
      buildOfficeReservationQuote(officeReservation, {
        discountQuote: makeDiscountQuote(
          product,
          productSubtotal,
          freshApplications
        ),
      })
    );

    await expectAcceptedThenIdempotentRetry({
      payStateToken: tokenFor({
        reservation: officeReservation,
        quote: previousQuote,
        bookedAt: payStateBookedAt,
      }),
      affirmation: {
        quote: freshQuote,
        commitment: makeCommitment(product, freshApplications),
      },
      family: "office",
    });
  });

  test("keeps pricing_changed when an ordinary discount changes during acceptance", async () => {
    const undiscountedQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation)
    );
    const productSubtotal = undiscountedQuote.items[0].amount;
    const previousCode = makeOrdinaryDiscount({
      subtotalBefore: productSubtotal,
      amount: 1_000,
    });
    const previousReferrer = makeReferrer(previousCode.subtotalAfter);
    const previousQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(coworkProduct, productSubtotal, [
          previousCode,
          previousReferrer,
        ]),
      })
    );

    const currentCode = makeOrdinaryDiscount({
      subtotalBefore: productSubtotal,
      amount: 1_200,
    });
    const invitation = makeInvitation(currentCode.subtotalAfter);
    const currentReferrer = makeReferrer(invitation.subtotalAfter);
    const freshApplications = [
      currentCode,
      invitation,
      currentReferrer,
    ] as const;
    const freshQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(
          coworkProduct,
          productSubtotal,
          freshApplications
        ),
      })
    );
    const layer = makeServiceLayer({
      affirmation: {
        quote: freshQuote,
        commitment: makeCommitment(coworkProduct, freshApplications),
      },
      evaluateCheckoutReferral: () => Effect.succeed(eligible),
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({
          reservation,
          quote: previousQuote,
          bookedAt: payStateBookedAt,
        })
      )
    );
    expect(result.status).toBe("pricing_changed");
    const changedState = openFreshPayState(result);
    expect(changedState.changedKeys).toBeDefined();
    expect(changedState.referralCode).toBe(
      canonicalPromotionCodeSchema.make(referralCode)
    );
  });

  test("evaluates the code for the payable reservation's own customer without an account", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    const evaluatedCustomers: (typeof dotyposCustomerId)[] = [];
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      payableReservationCustomerId: referrerDotyposCustomerId,
      evaluateCheckoutReferral: (evaluation) =>
        Effect.sync(() => {
          evaluatedCustomers.push(evaluation.dotyposCustomerId);
          return eligible;
        }),
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      )
    );

    expect(result.status).toBe("accepted");
    expect(evaluatedCustomers).toEqual([referrerDotyposCustomerId]);
  });

  test("keeps a non-referral code unavailable", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    let evaluationCount = 0;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      codeKind: { kind: "other" },
      evaluateCheckoutReferral: () =>
        Effect.sync(() => {
          evaluationCount += 1;
          return eligible;
        }),
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      )
    );

    expect(result).toEqual({ status: "unavailable", reason: "code" });
    expect(evaluationCount).toBe(0);
  });

  test("keeps a pay state signed for another locale unavailable without evaluating the code", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    let evaluationCount = 0;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      evaluateCheckoutReferral: () =>
        Effect.sync(() => {
          evaluationCount += 1;
          return eligible;
        }),
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt }),
        "cs-CZ"
      )
    );

    expect(result).toEqual({ status: "unavailable", reason: "provider" });
    expect(evaluationCount).toBe(0);
  });

  test("keeps an unreadable pay-state token and a pricing failure unavailable", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    const affirmation: RepricedPayment = {
      quote,
      commitment: makeCommitment(coworkProduct, []),
    };
    const evaluateCheckoutReferral = () => Effect.succeed(eligible);

    expect(
      await Effect.runPromise(
        runAcceptCode(
          makeServiceLayer({ affirmation, evaluateCheckoutReferral }),
          "not-a-pay-state-token"
        )
      )
    ).toEqual({ status: "unavailable", reason: "provider" });
    expect(
      await Effect.runPromise(
        runAcceptCode(
          makeServiceLayer({
            affirmation,
            evaluateCheckoutReferral,
            pricingFailure: new DiscountAffirmationUnavailableError({
              message: "Calendar was unavailable.",
              discountIds: [],
            }),
          }),
          tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
        )
      )
    ).toEqual({ status: "unavailable", reason: "provider" });
  });

  test("carries the signed ordinary code into referral pricing and the fresh Pay state", async () => {
    const undiscountedQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation)
    );
    const productSubtotal = undiscountedQuote.items[0].amount;
    const code = makeOrdinaryDiscount({
      subtotalBefore: productSubtotal,
      amount: 1_000,
    });
    const previousQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(coworkProduct, productSubtotal, [
          code,
        ]),
      })
    );
    const freshApplications = [code, makeInvitation(code.subtotalAfter)];
    const freshQuote = Effect.runSync(
      buildCoworkReservationQuote(reservation, {
        discountQuote: makeDiscountQuote(
          coworkProduct,
          productSubtotal,
          freshApplications
        ),
      })
    );
    const affirmationInputs: PaymentPriceAffirmationInput[] = [];
    const layer = makeServiceLayer({
      affirmation: {
        quote: freshQuote,
        commitment: makeCommitment(coworkProduct, freshApplications),
      },
      onPricingAffirmation: (input) => affirmationInputs.push(input),
      evaluateCheckoutReferral: () => Effect.succeed(eligible),
    });
    const submittedCode = canonicalPromotionCodeSchema.make("SUMMER10");

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({
          reservation,
          quote: previousQuote,
          bookedAt: payStateBookedAt,
          submittedCode,
          submittedCodeDiscountId: ordinaryDiscountId,
          requestedDiscountCode: submittedCode,
        })
      )
    );

    expect(result.status).toBe("accepted");
    expect(affirmationInputs.map((input) => input.submittedCode)).toEqual([
      submittedCode,
    ]);
    const freshState = openFreshPayState(result);
    expect(freshState.submittedCode).toBe(submittedCode);
    expect(freshState.submittedCodeDiscountId).toBe(ordinaryDiscountId);
    expect(freshState.referralCode).toBe(
      canonicalPromotionCodeSchema.make(referralCode)
    );
    // Unlike code entry and payment, an accepted referral does not carry the
    // requested code forward. Whether it should is an open product question.
    expect(freshState.requestedDiscountCode).toBeUndefined();
  });

  test("keeps an already attributed customer's carried code and reports a signed total it no longer matches", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    const affirmationInputs: PaymentPriceAffirmationInput[] = [];
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      onPricingAffirmation: (input) => affirmationInputs.push(input),
      evaluateCheckoutReferral: () =>
        Effect.succeed({ kind: "already_accepted" } as const),
    });
    const carriedCode = canonicalPromotionCodeSchema.make("RFL12345");

    const consistent = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor(
          { reservation, quote, bookedAt: payStateBookedAt },
          (state) => ({
            ...state,
            referralCode: carriedCode,
          })
        )
      )
    );
    expect(consistent.status).toBe("already_accepted");
    expect(affirmationInputs[0]?.referralCode).toBe(carriedCode);
    expect(openFreshPayState(consistent).referralCode).toBe(carriedCode);

    const inconsistent = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor(
          { reservation, quote, bookedAt: payStateBookedAt },
          (state) => ({
            ...state,
            acceptedTotal: {
              ...state.acceptedTotal,
              value: state.acceptedTotal.value + 100,
            },
          })
        )
      )
    );
    expect(inconsistent.status).toBe("pricing_changed");
    expect(affirmationInputs[1]?.referralCode).toBeUndefined();
    const changedState = openFreshPayState(inconsistent);
    expect(changedState.referralCode).toBeUndefined();
    expect(changedState.changedKeys).toEqual({ itemKeys: [], sectionKeys: [] });
  });

  test.each([
    ["already_attributed", { status: "already_attributed" }],
    ["ineligible", { status: "ineligible" }],
    ["self_referral", { status: "unavailable", reason: "code" }],
    ["invalid_code", { status: "unavailable", reason: "code" }],
    ["unavailable", { status: "unavailable", reason: "code" }],
    ["pending_payment", { status: "unavailable", reason: "code" }],
    ["cycle", { status: "unavailable", reason: "code" }],
    ["disabled", { status: "unavailable", reason: "code" }],
    ["account_unavailable", { status: "unavailable", reason: "provider" }],
    ["referrer_changed", { status: "unavailable", reason: "provider" }],
  ] as const)(
    "reports the %s evaluation failure as %o without a refreshed Pay URL",
    async (reason, expected) => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      let pricingAffirmationCount = 0;
      const layer = makeServiceLayer({
        affirmation: {
          quote,
          commitment: makeCommitment(coworkProduct, []),
        },
        evaluateCheckoutReferral: () =>
          Effect.fail(new ReferralError({ reason })),
        onPricingAffirmation: () => {
          pricingAffirmationCount += 1;
        },
      });

      const result = await Effect.runPromise(
        runAcceptCode(
          layer,
          tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
        )
      );
      expect(result).toEqual(expected);
      expect(pricingAffirmationCount).toBe(0);
    }
  );

  test.each([
    ["database", registryOutage],
    [
      "Dotypos",
      new DotyposUnavailable({
        operation: "listReservations",
        reason: "server",
      }),
    ],
  ] as const)(
    "reports a %s outage during evaluation as a provider failure, never a code verdict",
    async (_source, outage) => {
      const log = capturedCloudLog();
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      let pricingAffirmationCount = 0;
      const layer = makeServiceLayer({
        affirmation: {
          quote,
          commitment: makeCommitment(coworkProduct, []),
        },
        evaluateCheckoutReferral: () => Effect.fail(outage),
        onPricingAffirmation: () => {
          pricingAffirmationCount += 1;
        },
      });

      const result = await Effect.runPromise(
        runAcceptCode(
          layer,
          tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
        ).pipe(Effect.provide(log.layer))
      );
      expect(result).toEqual({ status: "unavailable", reason: "provider" });
      expect(pricingAffirmationCount).toBe(0);
      const errors = log.lines.filter((line) => line.includes('"ERROR"'));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${outage._tag}"`);
    }
  );

  test("reports an outage of the referral registry as a provider failure", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    let evaluationCount = 0;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      codeKindFailure: registryOutage,
      evaluateCheckoutReferral: () =>
        Effect.sync(() => {
          evaluationCount += 1;
          return eligible;
        }),
    });

    const log = capturedCloudLog();
    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      ).pipe(Effect.provide(log.layer))
    );

    expect(result).toEqual({ status: "unavailable", reason: "provider" });
    expect(evaluationCount).toBe(0);
    const errors = log.lines.filter((line) => line.includes('"ERROR"'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"SqlError"');
  });

  test("reports a referral pricing provider failure as a provider failure, never a price change", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    const result = await Effect.runPromise(
      runAcceptCode(
        makeServiceLayer({
          affirmation: {
            quote,
            commitment: makeCommitment(coworkProduct, []),
          },
          evaluateCheckoutReferral: () => Effect.succeed(eligible),
          pricingFailure: new DiscountProviderError({
            reason: "provider_failure",
            message: "Dotypos was unavailable.",
          }),
        }),
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      )
    );

    expect(result).toEqual({ status: "unavailable", reason: "provider" });
  });

  test.each(["expired", "not_current", "dotypos_not_pending"] as const)(
    "reports a reservation that is no longer payable (%s) as a checkout failure with its reason",
    async (checkoutReason) => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      const layer = makeServiceLayer({
        affirmation: {
          quote,
          commitment: makeCommitment(coworkProduct, []),
        },
        checkoutUnavailable: new CheckoutUnavailableError({
          orderId: workspaceReservationIdSchema.make(
            "checkout-referral-service-test-reservation"
          ),
          reason: checkoutReason,
          restartKind: "cowork",
        }),
        evaluateCheckoutReferral: () => Effect.succeed(eligible),
      });

      const result = await Effect.runPromise(
        runAcceptCode(
          layer,
          tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
        )
      );

      expect(result).toEqual({
        status: "unavailable",
        reason: "checkout",
        checkoutReason,
      });
    }
  );

  test("neither evaluates nor reprices a referral once a payment attempt is active", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    let evaluationCount = 0;
    let pricingAffirmationCount = 0;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      activePaymentAttemptId: paymentAttemptIdSchema.make("attempt-id"),
      evaluateCheckoutReferral: () =>
        Effect.sync(() => {
          evaluationCount += 1;
          return eligible;
        }),
      onPricingAffirmation: () => {
        pricingAffirmationCount += 1;
      },
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      )
    );

    expect(result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
    });
    expect(evaluationCount).toBe(0);
    expect(pricingAffirmationCount).toBe(0);
  });

  test.each([
    [
      "a refused code",
      new ReferralError({ reason: "ineligible" }),
      { status: "ineligible" },
    ],
    [
      "an outage",
      registryOutage,
      { status: "unavailable", reason: "provider" },
    ],
  ] as const)(
    "answers %s at once, also when a payment attempt starts meanwhile",
    async (_name, failure, expected) => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      let payableReservationReadCount = 0;
      const layer = makeServiceLayer({
        affirmation: { quote, commitment: makeCommitment(coworkProduct, []) },
        activePaymentAttemptIdAfterPricing:
          paymentAttemptIdSchema.make("attempt-id"),
        evaluateCheckoutReferral: () => Effect.fail(failure),
        onPayableReservationRead: () => {
          payableReservationReadCount += 1;
        },
      });

      const result = await Effect.runPromise(
        runAcceptCode(
          layer,
          tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
        )
      );

      expect(result).toEqual(expected);
      expect(payableReservationReadCount).toBe(1);
    }
  );

  test("discards a referral repricing when a payment attempt starts meanwhile", async () => {
    const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
    let pricingAffirmationCount = 0;
    let payableReservationReadCount = 0;
    const layer = makeServiceLayer({
      affirmation: {
        quote,
        commitment: makeCommitment(coworkProduct, []),
      },
      activePaymentAttemptIdAfterPricing:
        paymentAttemptIdSchema.make("attempt-id"),
      evaluateCheckoutReferral: () => Effect.succeed(eligible),
      onPricingAffirmation: () => {
        pricingAffirmationCount += 1;
      },
      onPayableReservationRead: () => {
        payableReservationReadCount += 1;
      },
    });

    const result = await Effect.runPromise(
      runAcceptCode(
        layer,
        tokenFor({ reservation, quote, bookedAt: payStateBookedAt })
      )
    );

    expect(result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
    });
    expect(pricingAffirmationCount).toBe(1);
    expect(payableReservationReadCount).toBe(2);
  });

  test.each(["accepted", "pricing_changed"] as const)(
    "returns the %s replacement's sealed token and expiry from the same seal as its URL",
    async (expectedStatus) => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      const layer = makeServiceLayer({
        affirmation: {
          quote,
          commitment: makeCommitment(coworkProduct, []),
        },
        evaluateCheckoutReferral: () => Effect.succeed(eligible),
      });

      const result = await Effect.runPromise(
        runAcceptCode(
          layer,
          tokenFor(
            { reservation, quote, bookedAt: payStateBookedAt },
            (state) =>
              expectedStatus === "accepted"
                ? state
                : {
                    ...state,
                    acceptedTotal: {
                      ...state.acceptedTotal,
                      value: state.acceptedTotal.value + 100,
                    },
                  }
          )
        )
      );

      expect(result.status).toBe(expectedStatus);
      if (result.status !== expectedStatus || !("freshPayUrl" in result)) {
        throw new Error("Expected a replacement Pay state");
      }
      const urlToken = new URL(
        result.freshPayUrl ?? "",
        "https://deskohub.test"
      ).searchParams.get(payStateTokenQueryParam);
      expect(result.freshPayStateToken).toBe(urlToken ?? "missing");
      expect(result.expiresAt).toBe(
        PayState.expiresAt(openFreshPayState(result))
      );
    }
  );

  describe("hold deadline", () => {
    const acceptedPayState = (payStateToken: string) => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      const layer = makeServiceLayer({
        affirmation: { quote, commitment: makeCommitment(coworkProduct, []) },
        evaluateCheckoutReferral: () => Effect.succeed(eligible),
      });
      return Effect.runPromise(runAcceptCode(layer, payStateToken)).then(
        (result) => {
          expect(result.status).toBe("accepted");
          return openFreshPayState(result);
        }
      );
    };

    test("keeps the signed hold deadline while the token's expiry moves", async () => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));
      const payStateToken = tokenFor(
        { reservation, quote, bookedAt: payStateBookedAt },
        undefined,
        { issuedAt: Temporal.Now.instant().subtract({ minutes: 5 }) }
      );
      const signed = Effect.runSync(
        PayState.open(payStateToken).pipe(Effect.provide(TestSealedStateKeys))
      );

      const fresh = await acceptedPayState(payStateToken);

      expect(fresh.holdExpiresAt).toBe(payStateHoldExpiresAt);
      expect(PayState.expiresAt(fresh)).not.toBe(PayState.expiresAt(signed));
    });

    test("gives a token signed without the deadline its reservation's stored one", async () => {
      const quote = Effect.runSync(buildCoworkReservationQuote(reservation));

      const fresh = await acceptedPayState(
        tokenFor(
          { reservation, quote, bookedAt: payStateBookedAt },
          withoutPayStateHoldExpiry
        )
      );

      expect(fresh.holdExpiresAt).toBe(storedHoldExpiresAt);
    });
  });
});
