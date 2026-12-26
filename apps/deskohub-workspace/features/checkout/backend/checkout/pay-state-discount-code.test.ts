import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, type Mock, mock, spyOn, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import type { GoogleCalendarEvent } from "@deskohub/google-calendar";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { capturedCloudLog } from "@deskohub/workspace-backend/shared/testing/cloud-log-fixtures";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { type Duration, Effect, Layer, Schema } from "effect";
import { SqlError } from "effect/sql";
import type { WorkspaceE2EConfig } from "@/e2e/config";
import { isFreshOwnedPayStateUrl } from "@/e2e/referrals/checkout";
import { isOwnedReferralCheckoutReviewUrl } from "@/e2e/referrals/checkout-review";
import { workspaceE2ETimeouts } from "@/e2e/timeouts";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import {
  CheckoutPricingService,
  type ICheckoutPricingService,
} from "@/features/checkout/backend/checkout/checkout-pricing.service";
import {
  CheckoutPricingServiceMock,
  paymentPricingFrom,
} from "@/features/checkout/backend/checkout/checkout-pricing.service.mock";
import { CheckoutUnavailableError } from "@/features/checkout/backend/checkout/checkout-unavailable";
import type { CoworkCustomerQuote } from "@/features/checkout/backend/checkout/cowork-checkout-pricing";
import {
  buildSignedPayState,
  PayState,
  type PayStateReissue,
  PayStateTokenError,
  payStateTokenQueryParam,
  type SignedPayState,
  sealPayState,
  toFreshPayState,
} from "@/features/checkout/backend/checkout/pay-state";
import type { PayableCheckoutReadError } from "@/features/checkout/backend/checkout/payable-checkout.service";
import { PayableCheckoutMock } from "@/features/checkout/backend/checkout/payable-checkout.service.mock";
import {
  syntheticPayStateOrderId,
  withoutPayStateHoldExpiry,
} from "@/features/checkout/backend/checkout/signed-pay-state.test-utils";
import {
  checkoutSessionIdSchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import type { CheckoutSummaryChangedKeys } from "@/features/checkout/checkout-summary";
import {
  DiscountAffirmationUnavailableError,
  DiscountProviderError,
  discountIdSchema,
  PromotionCodeUnavailableError,
} from "@/features/discounts";
import { calendarSaleDiscountServiceLayer } from "@/features/discounts/calendar-sale.test-utils";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import {
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
} from "@/features/discounts/contracts";
import type { Locale } from "@/features/i18n";
import { orderIdSchema } from "@/features/order/order";
import type { ReferralService as ReferralServiceTag } from "@/features/referrals";
import { ReferralError } from "@/features/referrals/contracts";
import { WithheldReferralService } from "@/features/referrals/referral.service.mock";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { getSlowestSuccessfulCalendarLoad } from "@/shared/backend/config/google-calendar.config.test-utils";
import {
  SealedStateKeys,
  sealedStateKeyIdSchema,
} from "@/shared/backend/sealed-state-keys.service";
import {
  withActionDeadline,
  workspaceActionDeadline,
} from "@/shared/backend/workspace-action";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import type {
  CheckoutReferralResult,
  ICheckoutReferralService,
} from "./checkout-referral.service";
import { getSubmittedCodeMetadata } from "./pay-state-contract";
import type { ApplyDiscountCodeResult } from "./pay-state-discount-code";
import {
  buildPayStateCodeQuote,
  payStateDiscountOrderFixture,
} from "./pay-state-discount-code.test-utils";

mock.module("server-only", () => ({}));

const payStateBookedAt = instantStringSchema.make("2026-06-01T09:58:00.000Z");
const payStateHoldExpiresAt = instantStringSchema.make(
  "2099-06-01T10:08:00.000Z"
);
/** The deadline stored with the order, for tokens signed without one. */
const storedHoldExpiresAt = Temporal.Instant.from("2099-06-01T10:09:30Z");

const reservation = Schema.decodeSync(normalizedCoworkReservationOrderSchema)({
  kind: "cowork",
  entryTier: "basic",
  coffee: false,
  date: "2026-08-04",
  name: "Ada Lovelace",
  email: testEmailAddress("ada"),
  phone: "+420777000111",
});
const quote = buildCoworkReservationQuote(reservation);
const checkoutSessionId = checkoutSessionIdSchema.make("checkout-session-id");
const activeAttemptId = paymentAttemptIdSchema.make("attempt-id");
const submittedCodeDiscountId =
  Schema.decodeUnknownSync(discountIdSchema)("code-discount");
const appliedQuote = buildPayStateCodeQuote(
  reservation,
  submittedCodeDiscountId
);

const dotyposUnavailable = new DotyposUnavailable({
  operation: "getReservationStatus",
  request: "reservation.status",
  reason: "transport",
});
const databaseUnavailable = new EffectDrizzleQueryError({
  query: "select synthetic",
  params: [],
  cause: new Error("synthetic connection refused"),
});

/** Code entry's verdict when the displayed price holds and the code applies. */
const codeApplied = () => ({
  status: "affirmed" as const,
  priced: {
    kind: "cowork" as const,
    reservation,
    quote: appliedQuote,
    submittedCodeDiscountId,
  },
});

/** Code entry's verdict when the displayed price changed. */
const codePriceChanged = (changedKeys: CheckoutSummaryChangedKeys) => ({
  status: "pricing_changed" as const,
  priced: { kind: "cowork" as const, reservation, quote },
  changedKeys,
});

const makePayStateToken = async (input?: {
  readonly funded?: CoworkCustomerQuote;
  readonly requestedDiscountCode?: CanonicalPromotionCode;
  readonly locale?: Locale;
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  /** A code the signed state already applied. */
  readonly submittedCode?: CanonicalPromotionCode;
  readonly issuedAt?: Temporal.Instant;
  /** Seals it as a token issued before Pay states signed the hold deadline. */
  readonly withoutHoldExpiry?: true;
}) => {
  const state = await Effect.runPromise(
    buildSignedPayState(
      {
        locale: input?.locale ?? "en-US",
        reservation: input?.funded?.reservation ?? reservation,
        quote:
          input?.funded?.quote ?? (input?.submittedCode ? appliedQuote : quote),
        orderId: syntheticPayStateOrderId,
        bookedAt: payStateBookedAt,
        holdExpiresAt: payStateHoldExpiresAt,
        checkoutSessionId,
        requestedDiscountCode: input?.requestedDiscountCode,
        changedKeys: input?.changedKeys,
        ...getSubmittedCodeMetadata({
          submittedCode: input?.submittedCode,
          submittedCodeDiscountId,
        }),
      },
      { issuedAt: input?.issuedAt }
    ).pipe(Effect.provide(TestSealedStateKeys))
  );

  return await Effect.runPromise(
    sealPayState(
      input?.withoutHoldExpiry ? withoutPayStateHoldExpiry(state) : state
    ).pipe(Effect.provide(TestSealedStateKeys))
  );
};

type ReferralOperations = ReferralServiceTag["Service"];

const issueTestReferralReplacement = ({
  payStateToken,
  code,
}: Pick<
  Parameters<ICheckoutReferralService["acceptCode"]>[0],
  "payStateToken" | "code"
>) =>
  Effect.gen(function* () {
    const opened = yield* PayState.open(payStateToken);
    const referralCode = yield* Schema.decodeUnknownEffect(
      canonicalPromotionCodeSchema
    )(code);
    const issued = yield* PayState.issue({
      ...opened,
      holdExpiresAt:
        opened.holdExpiresAt ??
        instantStringSchema.make(storedHoldExpiresAt.toString()),
      submittedCode: undefined,
      submittedCodeDiscountId: undefined,
      requestedDiscountCode: undefined,
      referralCode,
    });
    return toFreshPayState(issued);
  }).pipe(Effect.provide(TestSealedStateKeys), Effect.orDie);

const repriceReferral = () =>
  Effect.succeed({
    quote,
    commitment: makeDiscountCommitment({
      product: { kind: "cowork", tier: "basic" },
      firstServiceDate: reservation.date,
      applications: [],
    }),
  });

type SubmissionInput = {
  readonly submittedCode?: string;
  readonly applyDiscountCode?: Mock<
    ICheckoutPricingService["applyDiscountCode"]
  >;
  readonly acceptCode?: Mock<ICheckoutReferralService["acceptCode"]>;
  readonly codeKind?: "referral" | "other";
  /** Replaces the code-kind lookup's result. */
  readonly lookupCodeKind?: Mock<ReferralOperations["lookupCodeKind"]>;
  /** Replaces the mocked code-kind lookup. */
  readonly referralService?: Layer.Layer<ReferralServiceTag>;
  readonly payStateToken?: string;
  readonly activePaymentAttemptId?: PaymentAttemptId;
  readonly activePaymentAttemptIdAfterPricing?: PaymentAttemptId;
  /** The order's payment state while it has an active attempt. */
  readonly activeAttemptPaymentState?: "pending" | "failed";
  readonly checkoutUnavailableAt?: 1 | 2;
  /** The live guard, first or second, that can't read the reservation. */
  readonly readFailure?: {
    readonly at: 1 | 2;
    readonly failure: PayableCheckoutReadError;
  };
  readonly requestedDiscountCode?: CanonicalPromotionCode;
  /** How long each live payable-checkout guard takes. */
  readonly confirmDuration?: Duration.Input;
  readonly rememberedReferralCode?: string;
  readonly rememberedReferralWritable?: boolean;
  /** Replaces the pricing stub, for example with real pricing. */
  readonly pricing?: Layer.Layer<CheckoutPricingService>;
  /**
   * Runs the real checkout referral acceptance over these referral and
   * pricing stubs instead of stubbing `acceptCode`.
   */
  readonly referralAcceptance?: {
    readonly evaluateCheckoutReferral: Mock<
      ReferralOperations["evaluateCheckoutReferral"]
    >;
    readonly repriceForPayment: Mock<Parameters<typeof paymentPricingFrom>[0]>;
    /** The keys acceptance opens and seals with; the test ring by default. */
    readonly sealedStateKeys?: Layer.Layer<
      SealedStateKeys,
      Layer.Error<typeof TestSealedStateKeys>
    >;
  };
};

const prepareSubmission = async (input?: SubmissionInput) => {
  const [
    { applyDiscountCodeToPayState },
    { CheckoutReferralService },
    { ReferralService },
  ] = await Promise.all([
    import("./pay-state-discount-code"),
    import("@/features/checkout/backend/checkout"),
    import("@/features/referrals"),
  ]);
  let payableReservationReadCount = 0;
  const getReservation = () => {
    const activePaymentAttemptId =
      payableReservationReadCount > 1
        ? (input?.activePaymentAttemptIdAfterPricing ??
          input?.activePaymentAttemptId ??
          null)
        : (input?.activePaymentAttemptId ?? null);
    return payStateDiscountOrderFixture({
      reservation,
      bookedAt: Temporal.Instant.from(payStateBookedAt),
      holdExpiresAt: storedHoldExpiresAt,
      activePaymentAttemptId,
      activeAttemptPaymentState: input?.activeAttemptPaymentState,
    });
  };
  const findReservation = mock(() => Effect.succeed(getReservation()));
  const confirm = mock((state: SignedPayState) =>
    Effect.sleep(input?.confirmDuration ?? 0).pipe(
      Effect.andThen(() => {
        payableReservationReadCount += 1;
        if (input?.readFailure?.at === payableReservationReadCount) {
          return Effect.fail(input.readFailure.failure);
        }
        return input?.checkoutUnavailableAt === payableReservationReadCount
          ? Effect.fail(
              new CheckoutUnavailableError({
                orderId: state.orderId,
                reason: "not_current",
                restartKind: state.reservation.kind,
              })
            )
          : Effect.succeed(getReservation());
      })
    )
  );
  const applyDiscountCode =
    input?.applyDiscountCode ?? mock(() => Effect.succeed(codeApplied()));
  const lookupCodeKind =
    input?.lookupCodeKind ??
    mock(() => Effect.succeed({ kind: input?.codeKind ?? "other" } as const));
  const acceptCode =
    input?.acceptCode ??
    mock<ICheckoutReferralService["acceptCode"]>(({ code, payStateToken }) =>
      issueTestReferralReplacement({ payStateToken, code }).pipe(
        Effect.map((fresh) => ({ status: "accepted", ...fresh }))
      )
    );
  const rememberedReferralCookie = {
    value: input?.rememberedReferralCode,
  };
  const referralService = Layer.mock(ReferralService, {
    lookupCodeKind,
  });
  const currentAccount = Layer.mock(CurrentCustomerAccount, {});
  const payStateToken =
    input?.payStateToken ??
    (await makePayStateToken({
      requestedDiscountCode: input?.requestedDiscountCode,
    }));
  const effect = applyDiscountCodeToPayState({
    locale: "en-US",
    payStateToken,
    submittedCode: input?.submittedCode ?? " save20 ",
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        input?.pricing ?? CheckoutPricingServiceMock({ applyDiscountCode }),
        PayableCheckoutMock(confirm).pipe(Layer.provide(TestSealedStateKeys)),
        Layer.mock(WorkspaceReservationRepository, {
          findById: findReservation,
        }),
        input?.referralService ?? referralService,
        input?.referralAcceptance === undefined
          ? Layer.mock(CheckoutReferralService, { acceptCode })
          : CheckoutReferralService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ReferralService, {
                    lookupCodeKind,
                    evaluateCheckoutReferral:
                      input.referralAcceptance.evaluateCheckoutReferral,
                  }),
                  CheckoutPricingServiceMock(
                    paymentPricingFrom(
                      input.referralAcceptance.repriceForPayment
                    )
                  ),
                  PayableCheckoutMock(confirm).pipe(
                    Layer.provide(
                      input.referralAcceptance.sealedStateKeys ??
                        TestSealedStateKeys
                    )
                  ),
                  input.referralAcceptance.sealedStateKeys ??
                    TestSealedStateKeys
                )
              )
            ),
        TestSealedStateKeys,
        RememberedReferral.inMemory(rememberedReferralCookie, {
          writable: input?.rememberedReferralWritable,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              ReferralReleaseGate.fromDecision(true),
              input?.referralService ?? referralService,
              currentAccount
            )
          )
        )
      )
    )
  );

  return {
    applyDiscountCode,
    acceptCode,
    findReservation,
    lookupCodeKind,
    effect,
    confirm,
    payStateToken,
    rememberedReferralCookie,
  };
};

/** Runs a submission, recording each outcome it reissued its Pay state for. */
const runSubmission = async (input?: SubmissionInput) => {
  const { effect, ...submission } = await prepareSubmission(input);
  const reissue = spyOn(PayState, "reissue");
  const { lines, layer } = capturedCloudLog();
  try {
    const result = await Effect.runPromise(Effect.provide(effect, layer));
    const errors = lines.filter((line) => line.includes('"ERROR"'));
    const reissues = reissue.mock.calls.map(
      ([state, outcome]): {
        readonly state: SignedPayState;
        readonly outcome: PayStateReissue;
      } => ({ state, outcome })
    );
    return { ...submission, result, reissues, errors };
  } finally {
    reissue.mockRestore();
  }
};

/** Runs a submission under an action deadline on an instant test clock. */
const runSubmissionWithinDeadline = async (
  deadline: Duration.Input,
  input?: SubmissionInput
) => {
  const { effect } = await prepareSubmission(input);
  return await effect.pipe(
    withActionDeadline(deadline),
    Effect.exit,
    withInstantSleeps,
    Effect.runPromise
  );
};

describe("applyDiscountCodeToPayState", () => {
  test.each(["SAVE20", "RFL12345"])(
    "rejects %s on a signed Entry pack order before looking up the code",
    async (submittedCode) => {
      const { quoteCoworkEntryPack } = await import(
        "./cowork-checkout-pricing"
      );
      const { monitorOption: _monitorOption, ...entryPackReservation } =
        reservation;
      const funded = await Effect.runPromise(
        quoteCoworkEntryPack({
          reservation: {
            ...entryPackReservation,
            entryTier: "open-space",
            coffee: true,
          },
          entryPack: {
            passId: orderIdSchema.make("00000000-0000-4000-8000-000000000001"),
            tier: "open-space",
          },
        })
      );
      const token = await makePayStateToken({ funded });
      await expect(
        makePayStateToken({
          funded,
          requestedDiscountCode:
            canonicalPromotionCodeSchema.make(submittedCode),
        })
      ).rejects.toBeInstanceOf(PayStateTokenError);
      const opened = await Effect.runPromise(
        PayState.open(token).pipe(Effect.provide(TestSealedStateKeys))
      );

      expect(opened.quote).toEqual(funded.quote);
      const scenario = await runSubmission({
        submittedCode,
        payStateToken: token,
      });

      expect(scenario.result).toEqual({
        status: "unavailable",
        reason: "code",
        freshPayUrl: undefined,
      });
      expect(scenario.lookupCodeKind).not.toHaveBeenCalled();
      expect(scenario.acceptCode).not.toHaveBeenCalled();
      expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
      expect(scenario.reissues).toEqual([]);
    }
  );

  test.each(["accepted", "already_accepted"] as const)(
    "remembers a typed referral code once it is %s, replacing the stored one",
    async (status) => {
      const scenario = await runSubmission({
        submittedCode: " rfl12345 ",
        codeKind: "referral",
        rememberedReferralCode: "RFLSHARED",
        acceptCode: mock(({ code, payStateToken }) =>
          issueTestReferralReplacement({ payStateToken, code }).pipe(
            Effect.map((fresh) => ({ status, ...fresh }))
          )
        ),
      });

      expect(scenario.result.status).toBe(status);
      expect(scenario.rememberedReferralCookie.value).toBe("RFL12345");
    }
  );

  test.each([
    { status: "already_attributed" },
    { status: "ineligible" },
    { status: "unavailable", reason: "code" },
  ] as const satisfies readonly CheckoutReferralResult[])(
    "keeps the stored code when a typed referral returns %o",
    async (rejected) => {
      const scenario = await runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        rememberedReferralCode: "RFLSHARED",
        acceptCode: mock(() => Effect.succeed(rejected)),
      });

      expect(scenario.result.status).toBe(rejected.status);
      expect(scenario.rememberedReferralCookie.value).toBe("RFLSHARED");
    }
  );

  test.each(["applied", "pricing_changed"] as const)(
    "keeps the stored code when a typed code is not accepted as a referral: %s",
    async (status) => {
      const changedKeys = {
        sectionKeys: ["order", "total"],
        itemKeys: ["product:cowork:basic", "total:final"],
      };
      const scenario = await runSubmission({
        submittedCode: "SAVE20",
        codeKind: "other",
        rememberedReferralCode: "RFLSHARED",
        applyDiscountCode: mock(() =>
          Effect.succeed(
            status === "applied" ? codeApplied() : codePriceChanged(changedKeys)
          )
        ),
      });

      expect(scenario.result.status).toBe(status);
      expect(scenario.rememberedReferralCookie.value).toBe("RFLSHARED");
    }
  );

  test("returns an accepted referral when the cookie write fails", async () => {
    const scenario = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      rememberedReferralCode: "RFLSHARED",
      rememberedReferralWritable: false,
    });

    expect(scenario.result.status).toBe("accepted");
    await expectReplacementFromOneSeal(scenario.result);
    expect(scenario.rememberedReferralCookie.value).toBe("RFLSHARED");
  });

  test("routes a referral through explicit acceptance and leaves the ordinary code slot free", async () => {
    const acceptCode = mock<ICheckoutReferralService["acceptCode"]>(
      ({ code, payStateToken }) =>
        issueTestReferralReplacement({ payStateToken, code }).pipe(
          Effect.map((fresh) => ({ status: "accepted", ...fresh }))
        )
    );
    const referral = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      acceptCode,
    });

    expect(referral.lookupCodeKind).toHaveBeenCalledWith({ code: "RFL12345" });
    expect(acceptCode).toHaveBeenCalledWith(
      expect.objectContaining({ code: "RFL12345", locale: "en-US" })
    );
    expect(referral.applyDiscountCode).not.toHaveBeenCalled();
    expect(referral.confirm).not.toHaveBeenCalled();
    expect(referral.result.status).toBe("accepted");
    if (referral.result.status !== "accepted") {
      throw new Error("Expected accepted referral result");
    }
    const acceptedToken = new URL(
      referral.result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    expect(acceptedToken).toBeTruthy();

    const ordinary = await runSubmission({
      submittedCode: "SAVE20",
      codeKind: "other",
      payStateToken: acceptedToken ?? "",
    });
    expect(ordinary.applyDiscountCode).toHaveBeenCalledWith(
      expect.objectContaining({
        submittedCode: "SAVE20",
        referralCode: "RFL12345",
      })
    );
    expect(ordinary.result.status).toBe("applied");
    expect(ordinary.reissues).toEqual([
      {
        state: expect.objectContaining({ referralCode: "RFL12345" }),
        outcome: expect.objectContaining({
          kind: "code_entered",
          code: "SAVE20",
        }),
      },
    ]);
  });

  test.each([
    [{ status: "unavailable", reason: "code" }, "unavailable"],
    [{ status: "already_attributed" }, "referral-already-attributed"],
    [{ status: "ineligible" }, "referral-ineligible"],
  ] as const)(
    "keeps a referral code with result %o in the box without promotion pricing",
    async (rejected, discountCodeError) => {
      const acceptCode = mock(() => Effect.succeed(rejected));
      const scenario = await runSubmission({
        submittedCode: "rfl12345",
        codeKind: "referral",
        acceptCode,
      });

      expect(scenario.result.status).toBe(rejected.status);
      expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
      expect(scenario.confirm).not.toHaveBeenCalled();
      const freshPayUrl =
        "freshPayUrl" in scenario.result
          ? scenario.result.freshPayUrl
          : undefined;
      if (!freshPayUrl) throw new Error("Expected a replacement Pay URL");
      expect(freshPayUrl).not.toContain("RFL12345");
      expect(scenario.reissues.map(({ outcome }) => outcome)).toEqual([
        {
          kind: "code_rejected",
          code: canonicalPromotionCodeSchema.make("RFL12345"),
          rejection: discountCodeError,
        },
      ]);
    }
  );

  test("seals a canonical code privately into a replacement pay state", async () => {
    const scenario = await runSubmission();

    expect(scenario.applyDiscountCode).toHaveBeenCalledWith(
      expect.objectContaining({
        reservation: expect.objectContaining({
          entryTier: "basic",
          date: reservation.date,
        }),
        dotyposCustomerId: "customer-id",
        locale: "en-US",
        quote,
        submittedCode: "SAVE20",
      })
    );
    expect(scenario.applyDiscountCode).toHaveBeenCalledWith(
      expect.objectContaining({
        bookedAt: Temporal.Instant.from(payStateBookedAt),
      })
    );
    expect(scenario.result.status).toBe("applied");
    if (scenario.result.status !== "applied") {
      throw new Error("Expected applied result");
    }

    expect(scenario.reissues).toEqual([
      {
        state: expect.objectContaining({ checkoutSessionId }),
        outcome: {
          kind: "code_entered",
          code: canonicalPromotionCodeSchema.make("SAVE20"),
          verdict: {
            status: "affirmed",
            priced: expect.objectContaining({ submittedCodeDiscountId }),
          },
        },
      },
    ]);
    expect(scenario.result.freshPayUrl).not.toContain("SAVE20");
    expect(JSON.stringify(scenario.result)).not.toContain("SAVE20");
    expect(JSON.stringify(scenario.result)).not.toContain("save20");
  });

  test("real refreshed action URLs satisfy both owned checkout guards", async () => {
    const scenario = await runSubmission();
    if (scenario.result.status !== "applied") {
      throw new Error("Expected applied result");
    }

    const baseUrl = "https://deskohub.test";
    const currentUrl = new URL(scenario.result.freshPayUrl, baseUrl).href;
    const previousUrl = new URL(
      `/en-US/checkout/pay?payState=${encodeURIComponent(scenario.payStateToken)}&orderId=${syntheticPayStateOrderId}`,
      baseUrl
    ).href;
    const config: WorkspaceE2EConfig = {
      baseUrl,
      expectedHost: new URL(baseUrl).host,
      bypassSecret: undefined,
      paymentProvider: "nexi",
      timeouts: workspaceE2ETimeouts,
    };

    expect([
      isFreshOwnedPayStateUrl(
        currentUrl,
        previousUrl,
        config,
        "en-US",
        syntheticPayStateOrderId
      ),
      isOwnedReferralCheckoutReviewUrl({
        actualUrl: currentUrl,
        baseUrl,
        expectedUrl: currentUrl,
        orderId: syntheticPayStateOrderId,
      }),
    ]).toEqual([true, true]);
  });

  test("returns one unavailable result for invalid syntax without loading checkout state", async () => {
    const scenario = await runSubmission({ submittedCode: "not valid!" });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "code",
      freshPayUrl: undefined,
    });
    expect(scenario.confirm).not.toHaveBeenCalled();
    expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
  });

  test("maps a specific backend eligibility reason to the generic field result while retaining the attempt", async () => {
    const applyDiscountCode = mock(() =>
      Effect.fail(
        new PromotionCodeUnavailableError({
          reason: "already_redeemed",
          message: "Already redeemed.",
        })
      )
    );
    const scenario = await runSubmission({ applyDiscountCode });

    expect(scenario.result.status).toBe("unavailable");
    expect(applyDiscountCode).toHaveBeenCalledTimes(1);
    if (scenario.result.status !== "unavailable") {
      throw new Error("Expected unavailable result");
    }
    expect(scenario.result.freshPayUrl).toBeTruthy();
    expect(scenario.reissues).toEqual([
      {
        state: expect.objectContaining({
          orderId: "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5",
        }),
        outcome: {
          kind: "code_rejected",
          code: canonicalPromotionCodeSchema.make("SAVE20"),
          rejection: "unavailable",
        },
      },
    ]);
    expect(scenario.result.freshPayUrl).not.toContain("SAVE20");
  });

  test("rejects a referral code exactly like an unknown code while referrals are withheld", async () => {
    // The ordinary code path finds no discount or voucher behind a referral
    // registry row, as PromotionCodeRepository.findByCode pins.
    const unknownCode = () =>
      mock(() =>
        Effect.fail(
          new PromotionCodeUnavailableError({
            reason: "unknown_code",
            message: "The submitted promotion code does not exist.",
          })
        )
      );
    const submit = (submittedCode: string) =>
      runSubmission({
        submittedCode,
        referralService: WithheldReferralService,
        applyDiscountCode: unknownCode(),
      });
    const fieldOutcome = async (
      scenario: Awaited<ReturnType<typeof submit>>
    ) => {
      if (scenario.result.status !== "unavailable") {
        throw new Error("Expected unavailable result");
      }
      const [reissue] = scenario.reissues;
      return {
        outcome: reissue?.outcome,
        referralCode: reissue?.state.referralCode,
        submittedCode: reissue?.state.submittedCode,
      };
    };

    const referral = await submit("RFL12345");
    const unknown = await submit("NOPE12345");

    expect(referral.acceptCode).not.toHaveBeenCalled();
    expect(referral.applyDiscountCode).toHaveBeenCalledWith(
      expect.objectContaining({ submittedCode: "RFL12345" })
    );
    expect(await fieldOutcome(referral)).toEqual({
      outcome: {
        kind: "code_rejected",
        code: canonicalPromotionCodeSchema.make("RFL12345"),
        rejection: "unavailable",
      },
      referralCode: undefined,
      submittedCode: undefined,
    });
    expect(await fieldOutcome(unknown)).toEqual({
      outcome: {
        kind: "code_rejected",
        code: canonicalPromotionCodeSchema.make("NOPE12345"),
        rejection: "unavailable",
      },
      referralCode: undefined,
      submittedCode: undefined,
    });
  });

  describe.each([
    // A slow successful Calendar retry between live guards that are slow but
    // well within the Dotypos timeout; together they just outlast the
    // ordinary 45-second deadline.
    ["production", "18 seconds"],
    ["preview", "8 seconds"],
  ] as const)(
    "in %s, with a Calendar load that succeeds on its retry",
    (deploymentEnvironment, liveGuardDuration) => {
      const submission = () => {
        const listEvents = mock((saleEvents: readonly GoogleCalendarEvent[]) =>
          Effect.sleep(
            getSlowestSuccessfulCalendarLoad(deploymentEnvironment)
          ).pipe(Effect.as(saleEvents))
        );
        return {
          listEvents,
          input: {
            confirmDuration: liveGuardDuration,
            pricing: CheckoutPricingService.Default.pipe(
              Layer.provide(
                calendarSaleDiscountServiceLayer({
                  calendarId: `apply-code-deadline-${deploymentEnvironment}`,
                  firstDay: Temporal.PlainDate.from("2026-05-01"),
                  lastDay: Temporal.PlainDate.from("2026-09-30"),
                  labels: { "en-US": "Summer sale", "cs-CZ": "Letní sleva" },
                  products: [{ kind: "cowork" }],
                  listEvents,
                })
              )
            ),
          } satisfies SubmissionInput,
        };
      };

      test("completes discount-code entry within its deadline", async () => {
        const { input, listEvents } = submission();

        const { getDiscountCodeChangeDeadline } = await import(
          "./pay-state-discount-code"
        );

        const exit = await runSubmissionWithinDeadline(
          getDiscountCodeChangeDeadline(deploymentEnvironment),
          input
        );

        expect(listEvents).toHaveBeenCalledTimes(1);
        expect(exit._tag).toBe("Success");
      });

      test("would be interrupted under the ordinary action deadline", async () => {
        const exit = await runSubmissionWithinDeadline(
          workspaceActionDeadline,
          submission().input
        );

        expect(exit).toMatchObject({
          _tag: "Failure",
          cause: {
            reasons: [{ error: { _tag: "WorkspaceActionTimeout" } }],
          },
        });
      });
    }
  );

  test.each([
    [
      "displayed discounts cannot be affirmed",
      new DiscountAffirmationUnavailableError({
        message: "Calendar was unavailable.",
        discountIds: [submittedCodeDiscountId],
      }),
    ],
    [
      "the code's provider is down",
      new DiscountProviderError({
        reason: "provider_failure",
        message: "Dotypos was unavailable.",
      }),
    ],
  ])(
    "keeps the price and the typed code, as not checked, when %s",
    async (_case, failure) => {
      const applyDiscountCode = mock(() => Effect.fail(failure));
      const scenario = await runSubmission({ applyDiscountCode });

      expect(scenario.result).toMatchObject({
        status: "unavailable",
        reason: "provider",
      });
      expect(applyDiscountCode).toHaveBeenCalledTimes(1);
      expect(scenario.reissues.map(({ outcome }) => outcome)).toEqual([
        {
          kind: "code_rejected",
          code: canonicalPromotionCodeSchema.make("SAVE20"),
          rejection: "not-checked",
        },
      ]);
      const replacement = await openFresh(scenario.result);
      expect(replacement.quote).toEqual(quote);
      expect(replacement.requestedDiscountCode).toBe(
        canonicalPromotionCodeSchema.make("SAVE20")
      );
      expect(replacement.submittedCode).toBeUndefined();
      expect(replacement.changedKeys).toBeUndefined();
      expect(scenario.result.freshPayUrl).not.toContain("SAVE20");
    }
  );

  test.each([
    ["before pricing, with Dotypos down", 1, dotyposUnavailable],
    ["after pricing, with Dotypos down", 2, dotyposUnavailable],
    ["before pricing, with the database down", 1, databaseUnavailable],
    ["after pricing, with the database down", 2, databaseUnavailable],
  ] as const)(
    "keeps the price, hold and typed code when the reservation can't be read %s",
    async (_case, at, failure) => {
      const scenario = await runSubmission({ readFailure: { at, failure } });

      expect(scenario.result).toMatchObject({
        status: "unavailable",
        reason: "provider",
      });
      expect(scenario.applyDiscountCode).toHaveBeenCalledTimes(at - 1);
      expect(scenario.errors).toHaveLength(1);
      expect(scenario.errors[0]).toContain(`"${failure._tag}"`);
      expect(scenario.errors[0]).not.toContain("SAVE20");
      expect(
        new URL(
          scenario.result.freshPayUrl ?? "",
          "https://deskohub.test"
        ).searchParams.get("discountCodeError")
      ).toBe("not-checked");
      const replacement = await openFresh(scenario.result);
      expect(replacement.quote).toEqual(quote);
      expect(replacement.holdExpiresAt).toBe(payStateHoldExpiresAt);
      expect(replacement.requestedDiscountCode).toBe(
        canonicalPromotionCodeSchema.make("SAVE20")
      );
      expect(replacement.submittedCode).toBeUndefined();
    }
  );

  test("reports the started payment, not the outage, when both happen", async () => {
    const scenario = await runSubmission({
      activePaymentAttemptIdAfterPricing: activeAttemptId,
      applyDiscountCode: mock(() =>
        Effect.fail(
          new DiscountProviderError({
            reason: "provider_failure",
            message: "Dotypos was unavailable.",
          })
        )
      ),
    });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
    });
  });

  test("applies a new code when the signed state only carries a requested code", async () => {
    const scenario = await runSubmission({
      requestedDiscountCode: canonicalPromotionCodeSchema.make("CAMPAIGN10"),
    });

    expect(scenario.applyDiscountCode).toHaveBeenCalledTimes(1);
    expect(scenario.result.status).toBe("applied");
  });

  test("returns a refreshed pricing_changed state before applying the code", async () => {
    const changedKeys = {
      sectionKeys: ["order", "total"],
      itemKeys: ["product:cowork:basic", "total:final"],
    };
    const applyDiscountCode = mock(() =>
      Effect.succeed(codePriceChanged(changedKeys))
    );
    const scenario = await runSubmission({ applyDiscountCode });

    expect(scenario.result.status).toBe("pricing_changed");
    if (scenario.result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }

    expect(scenario.reissues).toEqual([
      {
        state: expect.objectContaining({ checkoutSessionId }),
        outcome: {
          kind: "code_entered",
          code: canonicalPromotionCodeSchema.make("SAVE20"),
          verdict: expect.objectContaining({
            status: "pricing_changed",
            changedKeys,
          }),
        },
      },
    ]);
  });

  test("does not reprice after a payment attempt has become active", async () => {
    const scenario = await runSubmission({
      activePaymentAttemptId: activeAttemptId,
    });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
    });
    expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
  });

  test("reprices an order whose last payment attempt failed, before its retry", async () => {
    const scenario = await runSubmission({
      activePaymentAttemptId: activeAttemptId,
      activeAttemptPaymentState: "failed",
    });

    expect(scenario.result.status).not.toBe("unavailable");
    expect(scenario.applyDiscountCode).toHaveBeenCalledTimes(1);
  });

  test("discards a replacement summary when payment starts during repricing", async () => {
    const scenario = await runSubmission({
      activePaymentAttemptIdAfterPricing: activeAttemptId,
    });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
    });
    expect(scenario.applyDiscountCode).toHaveBeenCalledTimes(1);
    expect(scenario.confirm).toHaveBeenCalledTimes(2);
  });

  test("does not reprice a reservation that is no longer payable", async () => {
    const scenario = await runSubmission({
      checkoutUnavailableAt: 1,
    });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "not_current",
    });
    expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
    expect(scenario.confirm).toHaveBeenCalledTimes(1);
  });

  test("discards repricing when the reservation stops being payable", async () => {
    const scenario = await runSubmission({
      checkoutUnavailableAt: 2,
    });

    expect(scenario.result).toEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "not_current",
    });
    expect(scenario.applyDiscountCode).toHaveBeenCalledTimes(1);
    expect(scenario.confirm).toHaveBeenCalledTimes(2);
  });

  test("fails a pay state signed for another language without checking the code", async () => {
    const { effect, lookupCodeKind, confirm } = await prepareSubmission({
      payStateToken: await makePayStateToken({ locale: "cs-CZ" }),
    });

    const error = await Effect.runPromise(Effect.flip(effect));

    expect(error).toBeInstanceOf(PayStateTokenError);
    expect(error).toMatchObject({ code: "invalid-token" });
    expect(lookupCodeKind).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  test.each([
    [
      "changed keys",
      {
        changedKeys: {
          sectionKeys: ["total"],
          itemKeys: ["total:final"],
        },
      },
      "price_review_pending",
    ],
    [
      "an applied code",
      { submittedCode: canonicalPromotionCodeSchema.make("SAVE10") },
      "code_already_applied",
    ],
  ] as const)(
    "returns unavailable without checking the code when the pay state carries %s",
    async (_, payState, reason) => {
      const scenario = await runSubmission({
        payStateToken: await makePayStateToken(payState),
      });

      expect(scenario.result).toStrictEqual({
        status: "unavailable",
        reason,
        freshPayUrl: undefined,
      });
      expect(scenario.lookupCodeKind).not.toHaveBeenCalled();
      expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
    }
  );

  test("returns a referral's own pricing_changed replacement as is", async () => {
    const payStateToken = await makePayStateToken({
      changedKeys: { sectionKeys: ["total"], itemKeys: ["total:final"] },
    });
    const replacement = await Effect.runPromise(
      issueTestReferralReplacement({ payStateToken, code: "RFL12345" })
    );
    const changed = {
      status: "pricing_changed" as const,
      ...replacement,
    };
    const scenario = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      rememberedReferralCode: "RFLSHARED",
      acceptCode: mock(() => Effect.succeed(changed)),
    });

    expect(scenario.result).toBe(changed);
    expect(scenario.rememberedReferralCookie.value).toBe("RFLSHARED");
    expect(scenario.confirm).not.toHaveBeenCalled();
  });

  test("keeps a referral code in the box as not checked when pricing changed without a replacement", async () => {
    const scenario = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      acceptCode: mock(() =>
        Effect.succeed({ status: "pricing_changed" as const })
      ),
    });

    expect(scenario.result.status).toBe("unavailable");
    expect(scenario.reissues.map(({ outcome }) => outcome)).toEqual([
      {
        kind: "code_rejected",
        code: canonicalPromotionCodeSchema.make("RFL12345"),
        rejection: "not-checked",
      },
    ]);
  });

  test("keeps the typed code as not checked when the referral registry can't classify it", async () => {
    const scenario = await runSubmission({
      lookupCodeKind: mock(() =>
        Effect.fail(
          new SqlError.SqlError({
            reason: new SqlError.UnknownError({
              cause: new Error("synthetic connection refused"),
              message: "synthetic connection refused",
              operation: "query",
            }),
          })
        )
      ),
    });

    expect(scenario.result).toMatchObject({
      status: "unavailable",
      reason: "provider",
    });
    expect(scenario.errors).toHaveLength(1);
    expect(scenario.errors[0]).toContain('"SqlError"');
    expect(scenario.errors[0]).not.toContain("SAVE20");
    const replacement = await openFresh(scenario.result);
    expect(replacement.quote).toEqual(quote);
    expect(replacement.requestedDiscountCode).toBe(
      canonicalPromotionCodeSchema.make("SAVE20")
    );
    expect(scenario.acceptCode).not.toHaveBeenCalled();
    expect(scenario.applyDiscountCode).not.toHaveBeenCalled();
  });

  test.each(["applied", "pricing_changed"] as const)(
    "returns the %s replacement's sealed token and expiry from the same seal as its URL",
    async (status) => {
      const applyDiscountCode = mock(() =>
        Effect.succeed(
          status === "applied"
            ? codeApplied()
            : codePriceChanged({ sectionKeys: ["total"], itemKeys: [] })
        )
      );
      const scenario = await runSubmission({ applyDiscountCode });

      expect(scenario.result.status).toBe(status);
      await expectReplacementFromOneSeal(scenario.result);
    }
  );

  describe("hold deadline", () => {
    test("keeps it across an applied code while the token expiry moves", async () => {
      const issuedAt = Temporal.Now.instant().subtract({ minutes: 3 });
      const payStateToken = await makePayStateToken({ issuedAt });
      const signed = await Effect.runPromise(
        PayState.open(payStateToken).pipe(Effect.provide(TestSealedStateKeys))
      );

      const { result } = await runSubmission({ payStateToken });
      const fresh = await openFresh(result);

      expect(result.status).toBe("applied");
      expect(fresh.exp).toBeGreaterThan(signed.exp);
      expect(fresh.holdExpiresAt).toBe(payStateHoldExpiresAt);
    });

    test("keeps it in a rejected code's replacement", async () => {
      const { result } = await runSubmission({
        applyDiscountCode: mock(() =>
          Effect.fail(
            new PromotionCodeUnavailableError({
              reason: "unknown_code",
              message: "The submitted promotion code does not exist.",
            })
          )
        ),
      });

      expect(result).toMatchObject({ status: "unavailable", reason: "code" });
      expect((await openFresh(result)).holdExpiresAt).toBe(
        payStateHoldExpiresAt
      );
    });

    test("keeps it in a rejected referral's replacement", async () => {
      const { result, findReservation } = await runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        acceptCode: mock(() => Effect.succeed({ status: "ineligible" })),
      });

      expect(result.status).toBe("ineligible");
      expect((await openFresh(result)).holdExpiresAt).toBe(
        payStateHoldExpiresAt
      );
      expect(findReservation).not.toHaveBeenCalled();
    });

    test.each([
      ["an applied code", {}],
      [
        "a rejected referral",
        {
          submittedCode: "RFL12345",
          codeKind: "referral" as const,
          acceptCode: mock(() =>
            Effect.succeed({ status: "ineligible" as const })
          ),
        },
      ],
    ])(
      "signs the stored deadline into %s on a token issued without one",
      async (_case, submission) => {
        const payStateToken = await makePayStateToken({
          withoutHoldExpiry: true,
        });

        const { result } = await runSubmission({
          ...submission,
          payStateToken,
        });

        expect((await openFresh(result)).holdExpiresAt).toBe(
          instantStringSchema.make("2099-06-01T10:09:30.000Z")
        );
      }
    );
  });

  test("returns a rejected code's replacement with its sealed token and the code reason", async () => {
    const scenario = await runSubmission({
      applyDiscountCode: mock(() =>
        Effect.fail(
          new PromotionCodeUnavailableError({
            reason: "unknown_code",
            message: "The submitted promotion code does not exist.",
          })
        )
      ),
    });

    expect(scenario.result).toMatchObject({
      status: "unavailable",
      reason: "code",
    });
    await expectReplacementFromOneSeal(scenario.result);
  });

  test.each([
    [{ status: "already_attributed" }, { status: "already_attributed" }],
    [{ status: "ineligible" }, { status: "ineligible" }],
    [
      { status: "unavailable", reason: "code" },
      { status: "unavailable", reason: "code" },
    ],
    [
      { status: "unavailable", reason: "provider" },
      { status: "unavailable", reason: "provider" },
    ],
    [
      { status: "unavailable", reason: "checkout", checkoutReason: "expired" },
      { status: "unavailable", reason: "checkout", checkoutReason: "expired" },
    ],
    // A price change the referral flow could not sign is unexpected.
    [
      { status: "pricing_changed" },
      { status: "unavailable", reason: "provider" },
    ],
  ] as const)(
    "keeps the referral outcome %o as %o with a replacement from one seal",
    async (referralResult, expected) => {
      const scenario = await runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        acceptCode: mock(() => Effect.succeed(referralResult)),
      });

      expect(scenario.result).toMatchObject(expected);
      if ("checkoutReason" in expected) {
        expect(scenario.result).toHaveProperty(
          "checkoutReason",
          expected.checkoutReason
        );
      } else {
        expect(scenario.result).not.toHaveProperty("checkoutReason");
      }
      await expectReplacementFromOneSeal(scenario.result);
    }
  );

  test.each([
    [
      "the displayed discounts cannot be affirmed",
      () =>
        new DiscountAffirmationUnavailableError({
          message: "Calendar was unavailable.",
          discountIds: [],
        }),
    ],
    [
      "the discount provider is down",
      () =>
        new DiscountProviderError({
          reason: "provider_failure",
          message: "Dotypos was unavailable.",
        }),
    ],
  ] as const)(
    "reports a referral whose pricing fails because %s as a provider failure, never a price change",
    async (_, failure) => {
      const scenario = await runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        referralAcceptance: {
          evaluateCheckoutReferral: mock(() =>
            Effect.succeed({
              kind: "eligible" as const,
              code: ReferralCode.make("RFL12345"),
            })
          ),
          repriceForPayment: mock(() => Effect.fail(failure())),
        },
      });

      expect(scenario.result).toMatchObject({
        status: "unavailable",
        reason: "provider",
      });
      await expectReplacementFromOneSeal(scenario.result);
    }
  );

  test.each([
    [
      "a referral store outage",
      () =>
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            cause: new Error("synthetic connection refused"),
            message: "synthetic connection refused",
            operation: "query",
          }),
        }),
      "provider",
    ],
    [
      "an inactive referral code",
      () => new ReferralError({ reason: "unavailable" }),
      "code",
    ],
  ] as const)(
    "tells %s apart: a retry or a correction, without pricing",
    async (_, failure, reason) => {
      const repriceForPayment = mock(repriceReferral);
      const scenario = await runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        referralAcceptance: {
          evaluateCheckoutReferral: mock(() => Effect.fail(failure())),
          repriceForPayment,
        },
      });

      expect(scenario.result).toMatchObject({ status: "unavailable", reason });
      expect(repriceForPayment).not.toHaveBeenCalled();
      await expectReplacementFromOneSeal(scenario.result);
    }
  );

  test("neither evaluates nor reprices a referral once a payment attempt is active", async () => {
    const evaluateCheckoutReferral = mock(() =>
      Effect.succeed({
        kind: "eligible" as const,
        code: ReferralCode.make("RFL12345"),
      })
    );
    const repriceForPayment = mock(repriceReferral);
    const scenario = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      activePaymentAttemptId: activeAttemptId,
      referralAcceptance: { evaluateCheckoutReferral, repriceForPayment },
    });

    expect(scenario.result).toStrictEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
      freshPayUrl: undefined,
    });
    expect(evaluateCheckoutReferral).not.toHaveBeenCalled();
    expect(repriceForPayment).not.toHaveBeenCalled();
  });

  test("discards a referral repricing when a payment attempt starts meanwhile", async () => {
    const repriceForPayment = mock(repriceReferral);
    const scenario = await runSubmission({
      submittedCode: "RFL12345",
      codeKind: "referral",
      activePaymentAttemptIdAfterPricing: activeAttemptId,
      referralAcceptance: {
        evaluateCheckoutReferral: mock(() =>
          Effect.succeed({
            kind: "eligible" as const,
            code: ReferralCode.make("RFL12345"),
          })
        ),
        repriceForPayment,
      },
    });

    expect(scenario.result).toStrictEqual({
      status: "unavailable",
      reason: "checkout",
      checkoutReason: "payment_in_progress",
      freshPayUrl: undefined,
    });
    expect(repriceForPayment).toHaveBeenCalledTimes(1);
    expect(scenario.confirm).toHaveBeenCalledTimes(2);
  });

  test("reports a referral whose replacement checkout can't be sealed as a provider failure, never a price change", async () => {
    const testKeys = Effect.runSync(
      SealedStateKeys.pipe(Effect.provide(TestSealedStateKeys))
    );
    // The client's token still opens under its own key; the replacement is
    // sealed under the first key, which is too short for AES-256.
    const unsealableKeys = Layer.succeed(SealedStateKeys, {
      ...testKeys,
      ring: [
        { kid: sealedStateKeyIdSchema.make("broken"), key: Buffer.alloc(5) },
        ...testKeys.ring,
      ],
    });
    const acceptReferral = (
      sealedStateKeys: Layer.Layer<
        SealedStateKeys,
        Layer.Error<typeof TestSealedStateKeys>
      >
    ) =>
      runSubmission({
        submittedCode: "RFL12345",
        codeKind: "referral",
        referralAcceptance: {
          evaluateCheckoutReferral: mock(() =>
            Effect.succeed({
              kind: "eligible" as const,
              code: ReferralCode.make("RFL12345"),
            })
          ),
          repriceForPayment: mock(repriceReferral),
          sealedStateKeys,
        },
      });

    const sealed = await acceptReferral(TestSealedStateKeys);
    const unsealed = await acceptReferral(unsealableKeys);

    expect(sealed.result.status).toBe("accepted");
    expect(unsealed.result).toMatchObject({
      status: "unavailable",
      reason: "provider",
    });
  });
});

/** The Pay state a result's replacement token seals. */
const openFresh = (replacement: ApplyDiscountCodeResult) =>
  Effect.runPromise(
    PayState.open(replacement.freshPayStateToken ?? "").pipe(
      Effect.provide(TestSealedStateKeys)
    )
  );

/**
 * The result's replacement URL, sealed token and expiry all come from one
 * seal: the token is the URL's and the expiry is that state's.
 */
const expectReplacementFromOneSeal = async (
  replacement: ApplyDiscountCodeResult
) => {
  if (!replacement.freshPayUrl) throw new Error("Expected a replacement URL");
  const urlToken = new URL(
    replacement.freshPayUrl,
    "https://deskohub.test"
  ).searchParams.get(payStateTokenQueryParam);
  expect(urlToken).toBeTruthy();
  expect(replacement.freshPayStateToken).toBe(urlToken ?? "missing");
  const replacementState = await openFresh(replacement);
  expect(replacement.expiresAt).toBe(PayState.expiresAt(replacementState));
};
