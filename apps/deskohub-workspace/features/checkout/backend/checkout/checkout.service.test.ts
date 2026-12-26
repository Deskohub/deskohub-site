import {
  describe,
  expect,
  type Mock,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  type DotyposConditionalWriteFailure,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposUnavailable,
  dotyposApiTimeoutDefaultMilliseconds,
} from "@deskohub/dotypos";
import {
  ExternalAPIError,
  NetworkError,
  NexiRuntimeConfig,
  NexiService,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import { getCheckoutSubmitDeadline } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-submit-deadline";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { PaymentLifecycleStateError } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle-state";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import type { IWorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import {
  cardPaymentProviders,
  type PaymentProvider,
} from "@deskohub/workspace-domain/features/checkout/payment-provider";
import {
  type NormalizedCoworkReservationOrder,
  normalizedCoworkReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { reservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  ConfigProvider,
  type Context,
  Duration,
  Effect,
  Layer,
  Logger,
  References,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import {
  type CustomerAccountSectionsFixture,
  makeCustomerAccountSections,
  sectionAccountId,
} from "@/features/account/backend/customer-account-sections.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { makeAccountingDocumentSnapshot } from "@/features/accounting/accounting-document-snapshot";
import { payableCheckoutFromReservations } from "@/features/checkout/backend/checkout/payable-checkout.service";
import {
  checkoutSessionIdSchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import type { CheckoutSummaryChangedKeys } from "@/features/checkout/checkout-summary";
import type { PaymentReturnTarget } from "@/features/checkout/payment-return-target";
import type { CoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import { getMeetingRoomReservationQuote } from "@/features/checkout/reservation-quote-meeting-room";
import { buildOfficeReservationQuote } from "@/features/checkout/reservation-quote-office";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import {
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
  type DiscountQuote,
  discountIdSchema,
} from "@/features/discounts/contracts";
import {
  DiscountAffirmationUnavailableError,
  DiscountClaimError,
} from "@/features/discounts/errors";
import type { Locale } from "@/features/i18n";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import {
  dotyposHoldFixture,
  payableReservationFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import { withCoworkProductFields } from "@/features/reservation/cowork-reservation-product";
import {
  getStoredWorkspaceReservationDetails,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { getSlowestSuccessfulCalendarLoad } from "@/shared/backend/config/google-calendar.config.test-utils";
import { getNexiRequestTimeoutMilliseconds } from "@/shared/backend/config/nexi.config";
import { WorkspaceLoggerLive } from "@/shared/backend/logging/censorship";
import { expectScalarLogAnnotations } from "@/shared/testing/log-annotations.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { instantStringSchema } from "@/shared/utils/temporal";
import {
  type ReservationFulfillment,
  WorkspacePaidFulfillmentError,
} from "../fulfillment/reservation-fulfillment.service";
import { pendingNexiAttemptFixture } from "../holds/reservation-hold-cleanup.test-utils";
import { withReservationPaymentHandlers } from "../payment/order-payment-handlers.test-utils";
import { PaymentProviders } from "../payment/payment-provider";
import { PaymentProvidersFromNexi } from "../payment/payment-providers";
import type {
  IPaymentAttemptRepository,
  PaymentAttempt,
} from "../repositories/payment-attempt.repository";
import type { IPaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { CheckoutError } from "./checkout-error";
import type {
  ICheckoutPricingService,
  PaymentRepricingInput,
} from "./checkout-pricing.service";
import {
  CheckoutPricingServiceMock,
  paymentPricingFrom,
  type RepricedPayment,
} from "./checkout-pricing.service.mock";
import {
  CheckoutUnavailableError,
  type CheckoutUnavailableReason,
} from "./checkout-unavailable";
import {
  buildSignedPayState,
  PayState,
  payStateTokenQueryParam,
  sealPayState,
} from "./pay-state";
import { getSubmittedCodeMetadata } from "./pay-state-contract";
import type { PayableReservation } from "./payable-checkout.service";
import type { PayableCheckoutMock } from "./payable-checkout.service.mock";
import type { PaymentPageProviderObservation } from "./payment-page-provider-status";
import { withoutPayStateHoldExpiry } from "./signed-pay-state.test-utils";
import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";

/** Runs an effect with these variables over the test process environment. */
const withEnvironment = (values: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { ...process.env, ...values } })
  );

type LogAnnotations = Context.Service.Shape<
  typeof References.CurrentLogAnnotations
>;
const testEmailAddressForAda = testEmailAddress("ada");

mock.module("server-only", () => ({}));

const payStateBookedAt = instantStringSchema.make("2026-06-01T09:58:00.000Z");
/** The hold deadline test Pay states sign. */
const payStateHoldExpiresAt = instantStringSchema.make(
  "2099-06-20T09:58:00.000Z"
);
/** The deadline the held reservation stores, apart from the signed one. */
const storedHoldExpiresAt = instantStringSchema.make(
  "2099-06-20T10:00:00.000Z"
);

const testInstant = (value = "2026-06-01T10:00:00Z") =>
  Temporal.Instant.from(value);

const reservationData = Schema.decodeUnknownSync(
  normalizedCoworkReservationOrderSchema
)({
  kind: "cowork",
  entryTier: "reserved-desk",
  date: "2099-06-20",
  coffee: true,
  monitorOption: "2x27-qhd",
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420 777 777 777",
});

const meetingRoomReservationData = Schema.decodeUnknownSync(
  reservationOrderSchema("CZ")
)({
  kind: "meeting-room",
  duration: { unit: "hour", amount: 4 },
  reservationDate: "2099-06-20",
  startsAt: "2099-06-20T08:00:00Z",
  endsAt: "2099-06-20T12:00:00Z",
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420 777 777 777",
});
if (meetingRoomReservationData.kind !== "meeting-room") {
  throw new Error("Expected meeting-room reservation");
}

const money = (value: number, currency = "CZK") => ({
  value,
  exponent: 2,
  currency,
});

const discountId = Schema.decodeUnknownSync(discountIdSchema);
const canonicalCode = Schema.decodeUnknownSync(canonicalPromotionCodeSchema);

const application = {
  discount: {
    id: discountId("public-summer-sale"),
    label: "Letni sleva 50 %",
    adjustment: { kind: "percentage" as const, basisPoints: 5000 },
  },
  subtotalBefore: money(41_000),
  amount: money(20_500),
  subtotalAfter: money(20_500),
};

const undiscountedQuote: DiscountQuote = {
  product: { kind: "cowork", tier: "reserved-desk" },
  discountableSubtotal: money(41_000),
  discounts: [],
  totalDiscount: money(0),
  discountedSubtotal: money(41_000),
};

const discountedQuote: DiscountQuote = {
  product: { kind: "cowork", tier: "reserved-desk" },
  discountableSubtotal: money(41_000),
  discounts: [application],
  totalDiscount: money(20_500),
  discountedSubtotal: money(20_500),
};

const fullyDiscountedApplication = {
  ...application,
  discount: {
    ...application.discount,
    adjustment: { kind: "percentage" as const, basisPoints: 10_000 },
  },
  amount: money(41_000),
  subtotalAfter: money(0),
};

const fullyDiscountedQuote: DiscountQuote = {
  product: { kind: "cowork", tier: "reserved-desk" },
  discountableSubtotal: money(41_000),
  discounts: [fullyDiscountedApplication],
  totalDiscount: money(41_000),
  discountedSubtotal: money(0),
};

const zeroTotalReservation = Schema.decodeUnknownSync(
  normalizedCoworkReservationOrderSchema
)({
  kind: "cowork",
  entryTier: "open-space",
  date: "2099-06-20",
  coffee: false,
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420 777 777 777",
});

const zeroTotalQuote: DiscountQuote = {
  product: { kind: "cowork", tier: "open-space" },
  discountableSubtotal: money(29_000),
  discounts: [
    {
      discount: {
        ...application.discount,
        adjustment: { kind: "percentage" as const, basisPoints: 10_000 },
      },
      amount: money(29_000),
      subtotalBefore: money(29_000),
      subtotalAfter: money(0),
    },
  ],
  totalDiscount: money(29_000),
  discountedSubtotal: money(0),
};

const commitmentProduct = {
  kind: "cowork",
  tier: reservationData.entryTier,
} as const;
const emptyCommitment = makeDiscountCommitment({
  product: commitmentProduct,
  firstServiceDate: "2099-06-20",
  applications: [],
});
const privateCommitment = makeDiscountCommitment({
  product: commitmentProduct,
  firstServiceDate: "2099-06-20",
  applications: [
    {
      application,
      candidate: {
        discount: application.discount,
        provenance: {
          providerNamespace: "private-provider-namespace",
          providerReference: "private-provider-reference",
        },
      },
    },
  ],
});
const fullyDiscountedCommitment = makeDiscountCommitment({
  product: commitmentProduct,
  firstServiceDate: "2099-06-20",
  applications: [
    {
      application: fullyDiscountedApplication,
      candidate: {
        discount: fullyDiscountedApplication.discount,
        provenance: {
          providerNamespace: "private-provider-namespace",
          providerReference: "full-discount-reference",
        },
      },
    },
  ],
});

const buildPayStateToken = (input: {
  readonly orderId: string;
  readonly locale?: Locale;
  readonly reservation?: NormalizedCoworkReservationOrder;
  readonly quote?: CoworkReservationQuote;
  readonly checkoutSessionId?: string;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly requestedDiscountCode?: CanonicalPromotionCode;
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  readonly issuedAt?: Temporal.Instant;
  /** Seals it as a token issued before Pay states signed the hold deadline. */
  readonly withoutHoldExpiry?: true;
  readonly retriedAttemptId?: string;
}) =>
  Effect.runSync(
    Effect.gen(function* () {
      const reservation = input.reservation ?? reservationData;
      const state = yield* buildSignedPayState(
        {
          locale: input.locale ?? "en-US",
          reservation,
          quote: input.quote ?? buildCoworkReservationQuote(reservation),
          orderId: workspaceReservationIdSchema.make(input.orderId),
          bookedAt: payStateBookedAt,
          holdExpiresAt: payStateHoldExpiresAt,
          checkoutSessionId: checkoutSessionIdSchema.make(
            input.checkoutSessionId ?? "checkout-session-id"
          ),
          ...getSubmittedCodeMetadata({
            submittedCode: input.submittedCode,
            submittedCodeDiscountId: application.discount.id,
          }),
          requestedDiscountCode: input.requestedDiscountCode,
          changedKeys: input.changedKeys,
          ttlMilliseconds: 10 * 60 * 1000,
        },
        { issuedAt: input.issuedAt }
      );
      const boundState = input.retriedAttemptId
        ? {
            ...state,
            binding: "order" as const,
            checkoutSessionId: undefined,
            retriedAttemptId: paymentAttemptIdSchema.make(
              input.retriedAttemptId
            ),
          }
        : state;
      return yield* sealPayState(
        input.withoutHoldExpiry
          ? withoutPayStateHoldExpiry(boundState)
          : boundState
      );
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

/**
 * A pricing review hands out one seal: the token beside the fresh Pay URL is
 * the one inside it, and the expiry is that signed state's own.
 */
const expectFreshPayStateFromOneSeal = (result: {
  readonly freshPayUrl: string;
  readonly freshPayStateToken: string;
  readonly expiresAt: string;
}) => {
  const urlToken = new URL(
    result.freshPayUrl,
    "https://deskohub.test"
  ).searchParams.get(payStateTokenQueryParam);
  expect(result.freshPayStateToken).toBe(urlToken ?? "missing token");
  const freshState = Effect.runSync(
    PayState.open(result.freshPayStateToken).pipe(
      Effect.provide(TestSealedStateKeys)
    )
  );
  expect(result.expiresAt).toBe(new Date(freshState.exp * 1000).toISOString());
};

const buildMeetingRoomQuote = (
  discountQuote?: DiscountQuote,
  reservation = meetingRoomReservationData
) => {
  const quoteWithoutFingerprint = Effect.runSync(
    getMeetingRoomReservationQuote(reservation, {
      discountQuote,
    })
  );

  return {
    ...quoteWithoutFingerprint,
    fingerprint: getReservationQuoteFingerprint(
      reservation,
      quoteWithoutFingerprint
    ),
  };
};

const buildMeetingRoomPayStateToken = (input: {
  readonly orderId: string;
  readonly checkoutSessionId?: string;
  readonly quote?: ReturnType<typeof buildMeetingRoomQuote>;
  readonly reservation?: typeof meetingRoomReservationData;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly requestedDiscountCode?: CanonicalPromotionCode;
}) =>
  Effect.runSync(
    Effect.gen(function* () {
      const reservation = input.reservation ?? meetingRoomReservationData;
      const state = yield* buildSignedPayState({
        locale: "en-US",
        reservation,
        quote: input.quote ?? buildMeetingRoomQuote(undefined, reservation),
        orderId: workspaceReservationIdSchema.make(input.orderId),
        bookedAt: payStateBookedAt,
        holdExpiresAt: payStateHoldExpiresAt,
        checkoutSessionId: checkoutSessionIdSchema.make(
          input.checkoutSessionId ?? "meeting-room-checkout-session-id"
        ),
        ...getSubmittedCodeMetadata({
          submittedCode: input.submittedCode,
          submittedCodeDiscountId: application.discount.id,
        }),
        requestedDiscountCode: input.requestedDiscountCode,
        ttlMilliseconds: 10 * 60 * 1000,
      });
      return yield* sealPayState(state);
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

const buildStartedWholeDayReservation = () => {
  const today = Temporal.Now.zonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  ).toPlainDate();
  const reservation = Schema.decodeUnknownSync(reservationOrderSchema("CZ"))({
    kind: "meeting-room",
    duration: { unit: "day", amount: 1 },
    reservationDate: today.toString(),
    startsAt: today
      .toPlainDateTime()
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString(),
    endsAt: today
      .add({ days: 1 })
      .toPlainDateTime()
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString(),
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420 777 777 777",
  });
  if (reservation.kind !== "meeting-room") {
    throw new Error("Expected meeting-room reservation");
  }

  return reservation;
};

const buildEndedMeetingRoomReservation = () => {
  const yesterday = Temporal.Now.zonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  )
    .toPlainDate()
    .subtract({ days: 1 });
  const startsAt = yesterday
    .toPlainDateTime({ hour: 12 })
    .toZonedDateTime(workspaceSiteConstants.location.timeZone)
    .toInstant();

  return normalizedMeetingRoomReservationOrderSchema.make({
    kind: "meeting-room",
    duration: { unit: "hour", amount: 1 },
    reservationDate: yesterday.toString(),
    startsAt: startsAt.toString(),
    endsAt: startsAt.add({ hours: 1 }).toString(),
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420 777 777 777",
  });
};

const buildEndedOfficeReservation = () => {
  const yesterday = Temporal.Now.zonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  )
    .toPlainDate()
    .subtract({ days: 1 });

  return normalizedOfficeReservationOrderSchema.make({
    kind: "office",
    startsOn: yesterday.toString(),
    endsOn: yesterday.toString(),
    seats: 3,
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420 777 777 777",
  });
};

const buildSaleableCoworkReservation = (
  entryTier: "open-space" | "reserved-desk",
  date: string
) =>
  Schema.decodeUnknownSync(normalizedCoworkReservationOrderSchema)({
    kind: "cowork",
    entryTier,
    date,
    coffee: entryTier === "reserved-desk",
    ...(entryTier === "reserved-desk" && { monitorOption: "2x27-qhd" }),
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420 777 777 777",
  });

const buildOfficePayStateToken = (input: {
  readonly orderId: string;
  readonly reservation: ReturnType<typeof buildEndedOfficeReservation>;
}) =>
  Effect.runSync(
    Effect.gen(function* () {
      const quote = yield* buildOfficeReservationQuote(input.reservation);
      const state = yield* buildSignedPayState({
        locale: "en-US",
        reservation: input.reservation,
        quote,
        orderId: workspaceReservationIdSchema.make(input.orderId),
        bookedAt: payStateBookedAt,
        holdExpiresAt: payStateHoldExpiresAt,
        checkoutSessionId: checkoutSessionIdSchema.make(
          "office-checkout-session-id"
        ),
        ttlMilliseconds: 10 * 60 * 1000,
      });
      return yield* sealPayState(state);
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

const makeAttempt = (input: {
  readonly id: string;
  readonly orderId: string;
  readonly state?: "created" | "pending" | "failed";
  readonly securityToken?: string | null;
  readonly providerRedirectUrl?: string | null;
}): PaymentAttempt => ({
  ...pendingNexiAttemptFixture(
    workspaceReservationIdSchema.make(input.orderId),
    paymentAttemptIdSchema.make(input.id),
    testInstant()
  ),
  providerOrderId: input.id,
  state: input.state ?? "created",
  failureCode: input.state === "failed" ? "nexi_declined" : null,
  providerOrderCreatedAt: input.providerRedirectUrl ? testInstant() : null,
  amount: money(53_000),
  securityToken: input.securityToken ?? null,
  providerRedirectUrl: input.providerRedirectUrl ?? null,
});

const storedCustomerId = DotyposCustomerIdSchema.make(
  "stored-dotypos-customer-id"
);
const storedDotyposReservationId = DotyposReservationIdSchema.make(
  "dotypos-reservation-id"
);

const makeReservation = (
  orderId: string,
  overrides: Partial<PayableReservation> = {}
): PayableReservation =>
  withCoworkProductFields(
    payableReservationFixture({
      id: workspaceReservationIdSchema.make(orderId),
      dotyposCustomerId: storedCustomerId,
      dotyposReservationId: storedDotyposReservationId,
      reservationDetails: getStoredWorkspaceReservationDetails(reservationData),
      locale: "en-US",
      reservationHoldExpiresAt: testInstant(storedHoldExpiresAt),
      reservationCreatedAt: testInstant(),
      createdAt: testInstant(),
      updatedAt: testInstant(),
      ...overrides,
    })
  );

type Affirm = (
  input: PaymentRepricingInput
) => Effect.Effect<
  RepricedPayment,
  Effect.Error<ReturnType<ICheckoutPricingService["repriceForPayment"]>>
>;

type CreateHostedPage = (
  input: Parameters<NexiService["Service"]["createHostedPaymentPage"]>[0]
) => Effect.Effect<
  Omit<
    Effect.Success<
      ReturnType<NexiService["Service"]["createHostedPaymentPage"]>
    >,
    "orderId"
  >,
  Effect.Error<ReturnType<NexiService["Service"]["createHostedPaymentPage"]>>
>;

type CheckoutHarnessOptions = {
  readonly orderId: string;
  readonly legalConsent?: boolean;
  readonly earlyPerformanceConsent?: boolean;
  readonly payStateToken?: string;
  readonly locale?: Locale;
  readonly acceptedQuote?: CoworkReservationQuote;
  readonly coworkPassesEnabled?: boolean;
  /** Whether the submission accepts the terms that cover automatic renewal. */
  readonly renewalOffered?: boolean;
  readonly checkoutSessionId?: string;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly requestedDiscountCode?: CanonicalPromotionCode;
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  readonly reservationOverrides?: Partial<PayableReservation>;
  /**
   * The order as read again under the account lock, when it changed after
   * the payable check: another submission of it started a payment.
   */
  readonly lockedReservationOverrides?: Partial<
    ReturnType<typeof makeReservation>
  >;
  readonly confirm?: Mock<Parameters<typeof PayableCheckoutMock>[0]>;
  /** How long each default live payable-checkout guard takes. */
  readonly liveGuardDuration?: Duration.Input;
  readonly activeAttempt?: ReturnType<typeof makeAttempt> | null;
  readonly affirm?: Mock<Affirm>;
  readonly createPendingProviderAttempt?: Mock<
    IPaymentLifecycleRepository["createPendingProviderAttempt"]
  >;
  readonly completeInternalPayment?: Mock<
    IPaymentLifecycleRepository["completeInternalPayment"]
  >;
  readonly createHostedPaymentPage?: Mock<CreateHostedPage>;
  /** What Nexi knows about an order; it doesn't answer by default. */
  readonly findOrder?: Mock<NexiService["Service"]["getOrder"]>;
  readonly connectionFallback?: boolean;
  /** The provider that takes every card payment of this checkout. */
  readonly cardProvider?: PaymentProvider;
  readonly run?: Mock<ReservationFulfillment["Service"]["run"]>;
  readonly accountAuthority?: CustomerAccountSectionsFixture;
  readonly savedCardId?: string;
  readonly findContract?: SavedCardContractRepository["Service"]["findContract"];
  readonly returnTarget?: PaymentReturnTarget;
  readonly resumePayment?: "card" | "qr";
  readonly concurrentCardAdmission?: boolean;
  /** The shared window's card; the attached one without it. */
  readonly findWindowCard?: () => PaymentAttempt;
  readonly sharedWindow?: "visible" | "under_account_lock";
  readonly useRealPayableCheckout?: boolean;
  readonly resumeNow?: Temporal.Instant;
  readonly publicPaymentExpiresAt?: Temporal.Instant;
  readonly observePaymentPage?: () => Effect.Effect<PaymentPageProviderObservation>;
  readonly startPayment?: {
    readonly method: "card" | "qr";
    readonly fio?: { readonly accountKey: string };
  };
};

const createCheckoutHarness = async (options: CheckoutHarnessOptions) => {
  const locale = options.locale ?? "en-US";
  const { CheckoutService } = await import("./checkout.service");
  const { PayableCheckoutMock } = await import(
    "./payable-checkout.service.mock"
  );
  const { LegalEvidenceEventRepository } = await import(
    "../repositories/legal-evidence-event.repository"
  );
  const { PaymentAttemptRepository } = await import(
    "../repositories/payment-attempt.repository"
  );
  const { PaymentLifecycleRepository } = await import(
    "../repositories/payment-lifecycle.repository"
  );
  const { recordCheckoutAnalytics } = await import(
    "@/features/checkout/backend/analytics/checkout-analytics.service.mock"
  );
  const { ReservationFulfillment } = await import(
    "../fulfillment/reservation-fulfillment.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );

  const createdAttempt = makeAttempt({
    id: `attempt-${options.orderId}`,
    orderId: options.orderId,
  });
  const attachedAttempt = {
    ...createdAttempt,
    provider: options.cardProvider ?? createdAttempt.provider,
    state: "pending" as const,
    providerOrderCreatedAt: testInstant(),
    securityToken: "provider-security-token",
    providerRedirectUrl: "https://payments.example/hosted",
  };
  const createPendingProviderAttempt =
    options.createPendingProviderAttempt ??
    mock(() =>
      Effect.succeed(
        options.concurrentCardAdmission ? attachedAttempt : createdAttempt
      )
    );
  let concurrentCardAdmitted = false;
  const internalAttempt = {
    ...createdAttempt,
    provider: "internal" as const,
    providerOrderId: null,
    state: "paid" as const,
    amount: money(0),
  };
  const completeInternalPayment =
    options.completeInternalPayment ??
    mock(() =>
      Effect.succeed({
        attempt: internalAttempt,
        changed: true,
        timestamp: testInstant(),
      })
    );
  const fulfillPaidOrder = options.run ?? mock(() => Effect.void);
  const analytics = recordCheckoutAnalytics();
  const recordLegalEvidence = mock<
    typeof LegalEvidenceEventRepository.Service.recordMany
  >(() => Effect.succeed([]));
  const findNewestAttempt = mock<
    IPaymentAttemptRepository["findNewestForReservation"]
  >(() => Effect.succeed(null));
  const findAttempt = mock<IPaymentAttemptRepository["findById"]>(() =>
    Effect.succeed(options.activeAttempt ?? null)
  );
  const attachHostedPaymentPage = mock(() => Effect.succeed(attachedAttempt));
  const markTerminalForReservation = mock(() =>
    Effect.succeed({
      attempt: {
        ...createdAttempt,
        state: "failed" as const,
        failureCode: "nexi_hpp_create_failed",
        lastProviderStatus: "hpp_create_failed",
      },
      changed: true,
      timestamp: testInstant(),
    })
  );
  const paymentAttempts = {
    findById: findAttempt,
    findNewestForReservation: findNewestAttempt,
    findByProviderOrderId: mock(() => Effect.succeed(null)),
    findDisplayableForReservation: mock(() => Effect.succeed(null)),
  } satisfies Partial<IPaymentAttemptRepository>;
  const createPendingQrAttempt = mock<
    IPaymentLifecycleRepository["createPendingQrAttempt"]
  >(() =>
    Effect.succeed({
      ...createdAttempt,
      provider: "fio",
      providerOrderId: "1000000382",
      state: "pending",
    })
  );
  const recordSessionFailure = mock<
    IPaymentLifecycleRepository["recordSessionFailure"]
  >(() => Effect.void);
  const paymentLifecycle = {
    recordSessionFailure,
    createPendingQrAttempt,
    createPendingProviderAttempt: (input) =>
      createPendingProviderAttempt(input).pipe(
        Effect.map((attempt) => {
          if (options.concurrentCardAdmission) {
            concurrentCardAdmitted = true;
            return attempt;
          }
          return { ...attempt, providerOrderId: input.providerOrderId };
        })
      ),
    completeInternalPayment,
    attachProviderSession: attachHostedPaymentPage,
    markPaid: mock(() =>
      Effect.succeed({
        attempt: createdAttempt,
        changed: true,
        timestamp: testInstant(),
      })
    ),
    markTerminal: markTerminalForReservation,
  } satisfies Partial<IPaymentLifecycleRepository>;

  const reservationRecord = makeReservation(options.orderId, {
    locale,
    ...options.reservationOverrides,
  });
  const updateReservationDetails = mock<
    IWorkspaceReservationRepository["updateReservationDetails"]
  >(({ id, reservationDetails, locale }) =>
    Effect.succeed(
      withCoworkProductFields({
        ...reservationRecord,
        id,
        reservationDetails,
        locale,
      })
    )
  );
  const confirm =
    options.confirm ??
    mock(() =>
      options.liveGuardDuration === undefined
        ? Effect.succeed(reservationRecord)
        : Effect.sleep(options.liveGuardDuration).pipe(
            Effect.as(reservationRecord)
          )
    );
  const recordPaymentReturnTarget = mock(
    (_input: {
      readonly id: string;
      readonly paymentReturnTarget: PaymentReturnTarget | undefined;
    }): Effect.Effect<void, EffectDrizzleQueryError> => Effect.void
  );
  const lockedReservationRecord = options.lockedReservationOverrides
    ? { ...reservationRecord, ...options.lockedReservationOverrides }
    : reservationRecord;
  // Whether each read of the order happened while the account lock was held.
  const rereadUnderAccountLock: boolean[] = [];
  const reservations = {
    findEntryPackClaim: () => Effect.undefined,
    findById: mock(() =>
      Effect.sync(() => {
        rereadUnderAccountLock.push(
          options.accountAuthority?.lockProbe?.held === true
        );
        return lockedReservationRecord;
      })
    ),
    findCurrentByCheckoutSessionKey: () =>
      Effect.succeed(lockedReservationRecord),
    updateReservationDetails,
    recordPaymentReturnTarget,
  };
  const updateReservation = mock(
    (_input: {
      readonly note?: string;
    }): Effect.Effect<void, DotyposConditionalWriteFailure> => Effect.void
  );
  const dotypos = {
    getReservationStatus: () => Effect.succeed("NEW" as const),
    updateReservation: (input) =>
      updateReservation(input).pipe(
        Effect.as({
          ...dotyposHoldFixture(input.reservationId),
          note: input.note,
        })
      ),
  } satisfies Partial<DotyposService["Service"]>;
  const createHostedPaymentPage =
    options.createHostedPaymentPage ??
    mock(() =>
      Effect.succeed({
        securityToken: "provider-security-token",
        hostedPage: "https://payments.example/hosted",
      })
    );
  const findOrder =
    options.findOrder ??
    mock<NexiService["Service"]["getOrder"]>(() =>
      Effect.fail(new NetworkError({ message: "Nexi does not answer" }))
    );
  const nexi = {
    getOrder: findOrder,
    createHostedPaymentPage: (
      input: Parameters<
        (typeof NexiService.Service)["createHostedPaymentPage"]
      >[0]
    ) =>
      createHostedPaymentPage(input).pipe(
        Effect.map((session) => ({ orderId: input.orderId, ...session }))
      ),
    verifyPaymentOutcome: mock(() => Effect.die("not used")),
  };
  const affirm =
    options.affirm ??
    mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData),
        commitment: emptyCommitment,
      })
    );
  const paymentPricing = paymentPricingFrom(affirm);

  const accountAuthority = makeCustomerAccountSections(
    options.accountAuthority ?? { session: null }
  );

  const { AccountingDocumentSnapshots } = await import(
    "@/features/accounting/backend/accounting-document-snapshots"
  );
  const { PaymentPageProviderStatus } = await import(
    "./payment-page-provider-status"
  );
  const observePaymentPage = mock(
    options.observePaymentPage ?? (() => Effect.succeed("no_activity" as const))
  );
  const { QrPaymentRepository } = await import(
    "../repositories/qr-payment.repository"
  );
  const { FioPollWake } = await import("../fio/fio-poll-wake.service");
  const effect = Effect.gen(function* () {
    if (options.resumeNow)
      yield* TestClock.setTime(options.resumeNow.epochMilliseconds);
    const service = yield* CheckoutService;
    const input = {
      payStateToken:
        options.payStateToken ??
        buildPayStateToken({
          orderId: options.orderId,
          locale,
          quote: options.acceptedQuote,
          checkoutSessionId: options.checkoutSessionId,
          submittedCode: options.submittedCode,
          requestedDiscountCode: options.requestedDiscountCode,
          changedKeys: options.changedKeys,
        }),
      legalConsent: options.legalConsent ?? true,
      documents: getPublishedPaymentDocuments(
        locale,
        options.renewalOffered ?? false
      ),
      earlyPerformanceConsent: options.earlyPerformanceConsent ?? true,
      ...(options.returnTarget && { returnTarget: options.returnTarget }),
      ...(options.savedCardId && { savedCardId: options.savedCardId }),
    };
    if (options.resumePayment) {
      return yield* service.resumeReservationPayment(
        {
          reservationId: reservationRecord.id,
          method: options.resumePayment,
          fio: { accountKey: "receiving-account" },
        },
        locale
      );
    }
    if (options.startPayment) {
      return yield* service.startReservationPayment(
        { ...input, ...options.startPayment },
        locale
      );
    }
    return yield* service.createHostedPaymentCheckout(input, locale);
  }).pipe(
    Effect.provide(
      CheckoutService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            accountAuthority.layer,
            Layer.mock(SavedCardContractRepository, {
              findContract:
                options.findContract ??
                (() => Effect.die("unexpected contract lookup")),
            }),
            CheckoutPricingServiceMock(paymentPricing),
            Layer.mock(DotyposService, dotypos),
            Layer.effect(
              PaymentProviders,
              Effect.map(PaymentProviders, (providers) => ({
                ...providers,
                ...(options.cardProvider && {
                  forAttempt: () => providers.forAttempt("nexi"),
                }),
                selectForCustomer: (customer, retry) => {
                  if (options.cardProvider) {
                    return Effect.succeed(options.cardProvider);
                  }
                  return options.connectionFallback &&
                    retry?.unpaidOutcome === "fallback_eligible"
                    ? Effect.succeed("mock")
                    : providers.selectForCustomer(customer, retry);
                },
              }))
            ).pipe(
              Layer.provide(
                PaymentProvidersFromNexi.pipe(
                  Layer.provide(Layer.mock(NexiService, nexi))
                )
              )
            ),
            Layer.mock(WorkspaceReservationRepository, reservations),
            Layer.mock(PaymentAttemptRepository, paymentAttempts),
            CoworkPassesReleaseGate.fromDecision(
              options.coworkPassesEnabled ?? false
            ),
            Layer.mock(QrPaymentRepository, {
              findPaymentWindow: (reservationId) =>
                Effect.sync(() =>
                  options.resumePayment ||
                  concurrentCardAdmitted ||
                  options.sharedWindow === "visible" ||
                  (options.sharedWindow === "under_account_lock" &&
                    options.accountAuthority?.lockProbe?.held)
                    ? {
                        orderId: standaloneReservationOrderId(reservationId),
                        accountKey: "receiving-account",
                        cardAttemptId: options.activeAttempt?.id ?? null,
                        qrAttemptId: null,
                        expiresAt:
                          options.publicPaymentExpiresAt ??
                          testInstant(storedHoldExpiresAt),
                      }
                    : null
                ),
              findCardAttempt: () =>
                Effect.succeed(
                  options.concurrentCardAdmission && !concurrentCardAdmitted
                    ? null
                    : (options.findWindowCard?.() ?? attachedAttempt)
                ),
              findForReservation: () =>
                Effect.succeed({
                  orderId: createdAttempt.orderId,
                  attemptId: createdAttempt.id,
                  accountKey: "receiving-account",
                  variableSymbol: "1000000382",
                  amount: createdAttempt.amount,
                  expiresAt: testInstant(storedHoldExpiresAt),
                }),
            }),
            Layer.mock(AccountingDocumentSnapshots, {
              find: () =>
                Effect.succeed(
                  makeAccountingDocumentSnapshot({
                    workspaceReservationId: reservationRecord.id,
                    dotyposReservationId:
                      reservationRecord.dotyposReservationId,
                    dotyposCustomerId: reservationRecord.dotyposCustomerId,
                    locale,
                    prepared: {
                      kind: "cowork",
                      reservation: { ...reservationData, name: "Ada Example" },
                      quote: buildCoworkReservationQuote(reservationData),
                    },
                  })
                ),
            }),
            Layer.mock(PaymentPageProviderStatus, {
              observe: observePaymentPage,
            }),
            Layer.mock(FioPollWake, { wake: () => Effect.void }),
            Layer.mock(PaymentLifecycleRepository, paymentLifecycle),
            Layer.mock(ReservationFulfillment, {
              run: fulfillPaidOrder,
            }),
            analytics.layer,
            Layer.mock(LegalEvidenceEventRepository, {
              recordMany: recordLegalEvidence,
            }),
            TestSealedStateKeys
          ).pipe(withReservationPaymentHandlers, (services) =>
            (options.useRealPayableCheckout
              ? payableCheckoutFromReservations
              : PayableCheckoutMock(confirm)
            ).pipe(Layer.provideMerge(services))
          )
        )
      )
    )
  );

  return {
    effect: options.resumeNow
      ? effect.pipe(Effect.provide(TestClock.layer()))
      : effect,
    observePaymentPage,
    recordSessionFailure,
    accountEvents: accountAuthority.events,
    rereadUnderAccountLock,
    affirm,
    createPendingProviderAttempt,
    completeInternalPayment,
    findNewestAttempt,
    findAttempt,
    attachHostedPaymentPage,
    markTerminalForReservation,
    updateReservationDetails,
    recordPaymentReturnTarget,
    updateReservation,
    createHostedPaymentPage,
    findOrder,
    fulfillPaidOrder,
    analyticsEvents: analytics.messages,
    recordLegalEvidence,
    confirm,
    findReservation: reservations.findById,
    reservationRecord,
  };
};

describe("CheckoutService", () => {
  test("rejects QR and opens Nexi for only the Entry pack workstation add-on", async () => {
    const { quoteCoworkEntryPack } = await import("./cowork-checkout-pricing");
    const { orderIdSchema } = await import("@/features/order");
    const { quote } = await Effect.runPromise(
      quoteCoworkEntryPack({
        reservation: reservationData,
        entryPack: {
          passId: orderIdSchema.make(crypto.randomUUID()),
          tier: "reserved-desk",
        },
      })
    );
    const payment = (method: "card" | "qr") =>
      createCheckoutHarness({
        orderId: "0198c1a2-27c4-76a6-88fd-de52b44b417b",
        acceptedQuote: quote,
        coworkPassesEnabled: true,
        affirm: mock(() =>
          Effect.succeed({ quote, commitment: emptyCommitment })
        ),
        startPayment: { method, fio: { accountKey: "receiving-account" } },
      });

    const qr = await payment("qr");
    await expect(Effect.runPromise(qr.effect)).rejects.toMatchObject({
      code: "checkout_failed",
    });
    expect(qr.createHostedPaymentPage).not.toHaveBeenCalled();

    const card = await payment("card");
    expect(await Effect.runPromise(card.effect)).toMatchObject({
      status: "redirect",
    });
    expect(card.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
    const admission = card.createPendingProviderAttempt.mock.calls[0]?.[0];
    expect(admission).toMatchObject({
      provider: "nexi",
      amount: { value: 12_000, exponent: 2, currency: "CZK" },
    });
    expect(admission).not.toHaveProperty("publicPayment");
    expect(card.createHostedPaymentPage).toHaveBeenCalledTimes(1);
  });

  test.each([
    { reservation: reservationData, tier: "reserved-desk" },
    { reservation: zeroTotalReservation, tier: "open-space" },
  ] as const)(
    "the closed pass gate stops new payment for a held $tier Entry booking",
    async ({ reservation, tier }) => {
      const { quoteCoworkEntryPack } = await import(
        "./cowork-checkout-pricing"
      );
      const { orderIdSchema } = await import("@/features/order");
      const { quote } = await Effect.runPromise(
        quoteCoworkEntryPack({
          reservation,
          entryPack: { passId: orderIdSchema.make(crypto.randomUUID()), tier },
        })
      );
      const harness = await createCheckoutHarness({
        orderId: "0198c1a2-171d-7d67-8305-6d2910b843c0",
        acceptedQuote: quote,
        affirm: mock(() =>
          Effect.succeed({ quote, commitment: emptyCommitment })
        ),
      });
      await expect(Effect.runPromise(harness.effect)).rejects.toMatchObject({
        code: "entry_pack_unavailable",
      });
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.completeInternalPayment).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    }
  );

  test("recovers a held Entry booking's existing card attempt after the pass gate closes", async () => {
    const { quoteCoworkEntryPack } = await import("./cowork-checkout-pricing");
    const { orderIdSchema } = await import("@/features/order");
    const { quote } = await Effect.runPromise(
      quoteCoworkEntryPack({
        reservation: reservationData,
        entryPack: {
          passId: orderIdSchema.make(crypto.randomUUID()),
          tier: "reserved-desk",
        },
      })
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-b791-7532-8ecb-d87424cbaad3"
    );
    const activeAttempt = {
      ...makeAttempt({
        id: "active-entry-pack-attempt",
        orderId,
        state: "pending",
        securityToken: "fixture-security-token",
        providerRedirectUrl: "https://payments.example/entry-pack",
      }),
      amount: quote.payment.expectedPrice,
    };
    const harness = await createCheckoutHarness({
      orderId,
      acceptedQuote: quote,
      activeAttempt,
      resumeNow: testInstant("2026-06-01T10:01:00Z"),
      reservationOverrides: {
        activePaymentAttemptId: activeAttempt.id,
        paymentState: "pending",
      },
    });
    expect(await Effect.runPromise(harness.effect)).toMatchObject({
      status: "redirect",
      redirectUrl: activeAttempt.providerRedirectUrl,
    });
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("starts a public QR payment against the accepted reservation", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-06cf-784b-8680-c10d65fcc09d",
      startPayment: { method: "qr", fio: { accountKey: "receiving-account" } },
    });

    expect(await Effect.runPromise(harness.effect)).toMatchObject({
      status: "qr_pending",
      orderId: "0198c1a2-06cf-784b-8680-c10d65fcc09d",
      accountKey: "receiving-account",
    });
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  const createSharedCardResume = (input: {
    readonly now: Temporal.Instant;
    readonly expiresAt?: Temporal.Instant;
    readonly observe: () => Effect.Effect<PaymentPageProviderObservation>;
    readonly cardProvider?: PaymentProvider;
  }) =>
    createCheckoutHarness({
      cardProvider: input.cardProvider,
      orderId: "0198c1a2-6bf7-7d9a-8a46-a6b0969e4dc6",
      resumePayment: "card",
      resumeNow: input.now,
      publicPaymentExpiresAt:
        input.expiresAt ?? testInstant("2026-06-01T10:30:00Z"),
      observePaymentPage: input.observe,
      reservationOverrides: {
        paymentState: "pending",
        activePaymentAttemptId: paymentAttemptIdSchema.make(
          "attempt-public-card-reservation"
        ),
      },
    });

  test.each(cardPaymentProviders)(
    "reopens the existing shared %s card page when the provider order shows no activity",
    async (cardProvider) => {
      const harness = await createSharedCardResume({
        cardProvider,
        now: testInstant("2026-06-01T10:20:00Z"),
        observe: () => Effect.succeed("no_activity"),
      });

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        orderId: "0198c1a2-6bf7-7d9a-8a46-a6b0969e4dc6",
        redirectUrl: "https://payments.example/hosted",
      });
      expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
      expect(harness.affirm).toHaveBeenCalledTimes(0);
      expect(harness.recordLegalEvidence).toHaveBeenCalledTimes(0);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("does not reopen or replace the shared card page after the provider records payment or refusal", async () => {
    const harness = await createSharedCardResume({
      now: testInstant("2026-06-01T10:03:00Z"),
      observe: () => Effect.succeed("activity"),
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(0);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  test.each([
    ["before the fallback ends", "2026-06-01T10:05:59Z", "redirect"],
    ["at the fallback cutoff", "2026-06-01T10:06:00Z", "in_progress"],
  ] as const)(
    "handles unavailable Nexi observation %s",
    async (_, now, status) => {
      const harness = await createSharedCardResume({
        now: testInstant(now),
        observe: () => Effect.succeed("unknown"),
      });

      expect(await Effect.runPromise(harness.effect)).toMatchObject({ status });
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("does not reopen a card page when the shared cutoff elapses during observation", async () => {
    const harness = await createSharedCardResume({
      now: testInstant("2026-06-01T10:29:59Z"),
      observe: () =>
        TestClock.setTime(
          testInstant("2026-06-01T10:30:00Z").epochMilliseconds
        ).pipe(Effect.as("no_activity" as const)),
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  test("closes the card page when the cutoff passes within the same millisecond", async () => {
    const harness = await createSharedCardResume({
      now: testInstant("2026-06-01T10:30:00.000Z"),
      expiresAt: testInstant("2026-06-01T10:30:00.000500Z"),
      observe: () =>
        TestClock.adjust(Duration.nanos(900_000n)).pipe(
          Effect.as("no_activity" as const)
        ),
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["signed checkout", "nexi"],
    ["signed checkout", "mock"],
    ["status", "nexi"],
    ["status", "mock"],
  ] as const)(
    "checks the activity of a concurrently attached card during %s with %s",
    async (entry, cardProvider) => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-dcf5-7a11-8a92-665b1184ae7b"
      );
      const accepted = makeAttempt({ orderId, id: "existing-attempt" });
      const harness = await createCheckoutHarness({
        orderId,
        cardProvider,
        concurrentCardAdmission: true,
        startPayment:
          entry === "signed checkout"
            ? { method: "card", fio: { accountKey: "receiving-account" } }
            : undefined,
        resumePayment: entry === "status" ? "card" : undefined,
        resumeNow: testInstant("2026-06-01T10:03:00Z"),
        publicPaymentExpiresAt: testInstant("2026-06-01T10:30:00Z"),
        activeAttempt: accepted,
        reservationOverrides:
          entry === "status"
            ? {
                paymentState: "pending",
                activePaymentAttemptId: accepted.id,
              }
            : undefined,
        observePaymentPage: () => Effect.succeed("activity"),
      });

      expect(await Effect.runPromise(harness.effect)).toEqual({
        status: "in_progress",
      });
      expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("does not observe or replace the card page at the shared cutoff", async () => {
    const harness = await createSharedCardResume({
      now: testInstant("2026-06-01T10:30:00Z"),
      observe: () => Effect.succeed("no_activity"),
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(0);
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(0);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  test.each([
    ["an open window", undefined],
    ["an expired window", testInstant("2026-06-01T10:30:00Z")],
  ] as const)(
    "a legacy signed submission does not reopen a card page with %s",
    async (_, expiresAt) => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-bb2d-72b0-8482-892150fc34f6"
      );
      const attempt = makeAttempt({
        orderId,
        id: "legacy-shared-card",
        state: "pending",
        securityToken: "stored-card-token",
        providerRedirectUrl: "https://payments.example/shared-card",
      });
      const harness = await createCheckoutHarness({
        orderId,
        sharedWindow: "visible",
        publicPaymentExpiresAt: expiresAt,
        activeAttempt: attempt,
        reservationOverrides: {
          paymentState: "pending",
          activePaymentAttemptId: attempt.id,
        },
      });

      expect(await Effect.runPromise(harness.effect)).toEqual({
        status: "in_progress",
      });
      expect(harness.findAttempt).toHaveBeenCalledTimes(0);
      expect(harness.observePaymentPage).toHaveBeenCalledTimes(0);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("a legacy signed submission sees a shared window opened under the account lock", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-2f7c-7471-883f-fb29c9fd496a"
    );
    const attempt = makeAttempt({
      orderId,
      id: "new-shared-card",
      state: "pending",
      securityToken: "stored-card-token",
      providerRedirectUrl: "https://payments.example/new-shared-card",
    });
    const harness = await createCheckoutHarness({
      orderId,
      sharedWindow: "under_account_lock",
      activeAttempt: attempt,
      accountAuthority: { session: {}, lockProbe: { held: false } },
      lockedReservationOverrides: {
        paymentState: "pending",
        activePaymentAttemptId: attempt.id,
      },
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.rereadUnderAccountLock).toEqual([true]);
    expect(harness.findAttempt).toHaveBeenCalledTimes(0);
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(0);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  test.each(["at entry", "under the account lock"] as const)(
    "a QR selection never opens a pre-release card attempt found %s",
    async (discovery) => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-0f84-714d-81fd-3491555b09b6"
      );
      const attempt = makeAttempt({
        orderId,
        id: "existing-legacy-card",
        state: "pending",
        securityToken: "stored-card-token",
        providerRedirectUrl: "https://payments.example/pre-release-card",
      });
      const pending = {
        paymentState: "pending",
        activePaymentAttemptId: attempt.id,
      } satisfies Partial<PayableReservation>;
      const harness = await createCheckoutHarness({
        orderId,
        startPayment: {
          method: "qr",
          fio: { accountKey: "receiving-account" },
        },
        activeAttempt: attempt,
        reservationOverrides: discovery === "at entry" ? pending : undefined,
        lockedReservationOverrides:
          discovery === "under the account lock" ? pending : undefined,
      });

      expect(await Effect.runPromise(harness.effect)).toEqual({
        status: "in_progress",
      });
      expect(harness.observePaymentPage).toHaveBeenCalledTimes(0);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("a real order-bound retry token with a shared window reads no payment attempt", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-0093-7091-88d0-f9cc5757c57b"
    );
    const harness = await createCheckoutHarness({
      orderId,
      sharedWindow: "visible",
      useRealPayableCheckout: true,
      payStateToken: buildPayStateToken({
        orderId,
        retriedAttemptId: "synthetic-retried-attempt",
      }),
      reservationOverrides: { paymentState: "expired" },
    });

    expect(await Effect.runPromise(harness.effect)).toEqual({
      status: "in_progress",
    });
    expect(harness.findNewestAttempt).toHaveBeenCalledTimes(0);
    expect(harness.findAttempt).toHaveBeenCalledTimes(0);
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(0);
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(0);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  const createWindowlessResubmission = (input: {
    readonly now: Temporal.Instant;
    readonly observation: PaymentPageProviderObservation;
  }) => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-3bb6-7672-8bb9-798e2da0123f"
    );
    const attempt = makeAttempt({
      orderId,
      id: "windowless-card",
      state: "pending",
      securityToken: "stored-card-token",
      providerRedirectUrl: "https://payments.example/windowless-card",
    });
    return createCheckoutHarness({
      orderId,
      activeAttempt: attempt,
      resumeNow: input.now,
      observePaymentPage: () => Effect.succeed(input.observation),
      reservationOverrides: {
        paymentState: "pending",
        activePaymentAttemptId: attempt.id,
      },
    });
  };

  test("paying again reuses the windowless card page while the bank shows no activity on it", async () => {
    const harness = await createWindowlessResubmission({
      now: testInstant("2026-06-01T10:08:00Z"),
      observation: "no_activity",
    });

    expect(await Effect.runPromise(harness.effect)).toMatchObject({
      status: "redirect",
      redirectUrl: "https://payments.example/windowless-card",
    });
    expect(harness.observePaymentPage).toHaveBeenCalledTimes(1);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
  });

  test.each([
    ["the bank closed the page", "activity", "2026-06-01T10:08:00Z"],
    ["the bank can't be asked", "unknown", "2026-06-01T10:08:00Z"],
    ["the attempt was abandoned", "no_activity", "2026-06-01T10:30:00Z"],
  ] as const)(
    "paying again waits instead of handing out the windowless card page once %s",
    async (_case, observation, now) => {
      const harness = await createWindowlessResubmission({
        now: testInstant(now),
        observation,
      });

      expect(await Effect.runPromise(harness.effect)).toEqual({
        status: "in_progress",
      });
      expect(harness.recordPaymentReturnTarget).toHaveBeenCalledTimes(0);
      expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(0);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(0);
    }
  );

  test("does not require an early-performance request after the withdrawal period", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-1bea-70b9-853e-2f1f2bd003ee",
      earlyPerformanceConsent: false,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("redirect");
    expect(harness.recordLegalEvidence).toHaveBeenCalledWith([
      expect.objectContaining({
        evidence: expect.not.objectContaining({
          acknowledgements: expect.anything(),
        }),
      }),
      expect.anything(),
    ]);
  });

  test("rejects checkout without early-performance consent on the extended withdrawal date", async () => {
    setSystemTime(new Date("2026-11-28T12:00:00Z"));
    try {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-77be-7a82-81e0-62a6cf125055"
      );
      const reservation = normalizedCoworkReservationOrderSchema.make({
        ...reservationData,
        date: "2026-12-14",
      });
      const harness = await createCheckoutHarness({
        orderId,
        earlyPerformanceConsent: false,
        payStateToken: buildPayStateToken({ orderId, reservation }),
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        code: "early_performance_consent_required",
        message: "Early performance consent is required before checkout.",
      });
      expect(harness.confirm).toHaveBeenCalled();
      expect(harness.affirm).toHaveBeenCalled();
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      setSystemTime();
    }
  });

  describe("without the required early-performance request", () => {
    const nearTermReservation = () =>
      normalizedCoworkReservationOrderSchema.make({
        ...reservationData,
        date: Temporal.Now.zonedDateTimeISO(
          workspaceSiteConstants.location.timeZone
        )
          .toPlainDate()
          .add({ days: 1 })
          .toString(),
      });

    test("returns the pending price review first", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-83f1-7cd1-8ecb-40697d5bdc0a"
      );
      const harness = await createCheckoutHarness({
        orderId,
        earlyPerformanceConsent: false,
        payStateToken: buildPayStateToken({
          orderId,
          reservation: nearTermReservation(),
          changedKeys: {
            sectionKeys: ["total"],
            itemKeys: ["total:final"],
          },
        }),
      });

      const result = await Effect.runPromise(harness.effect);

      expect(result.status).toBe("pricing_changed");
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    });

    test("returns a repriced order's review first", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-f42a-77e2-881d-1783794909ba"
      );
      const reservation = nearTermReservation();
      const affirm = mock(() =>
        Effect.succeed({
          quote: buildCoworkReservationQuote(reservation, {
            discountQuote: undiscountedQuote,
          }),
          commitment: emptyCommitment,
        })
      );
      const harness = await createCheckoutHarness({
        orderId,
        earlyPerformanceConsent: false,
        affirm,
        payStateToken: buildPayStateToken({
          orderId,
          reservation,
          quote: buildCoworkReservationQuote(reservation, {
            discountQuote: discountedQuote,
          }),
          submittedCode: canonicalCode("SUMMER50"),
        }),
      });

      const result = await Effect.runPromise(harness.effect);

      expect(result.status).toBe("pricing_changed");
      expect(affirm).toHaveBeenCalled();
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    });
  });

  test("records the terms the submission accepted", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-1bea-70b9-853e-2f1f2bd003ee",
      renewalOffered: true,
    });

    await Effect.runPromise(harness.effect);

    const recorded = harness.recordLegalEvidence.mock.calls[0]?.[0];
    expect(recorded?.map(({ evidence }) => evidence.documentHash)).toEqual(
      listPaymentSubmitDocuments(
        getPublishedPaymentDocuments("en-US", true)
      ).map(({ hash }) => hash)
    );
  });

  test("records early-performance consent with the accepted terms of a near-term paid checkout", async () => {
    const nearTermReservation = normalizedCoworkReservationOrderSchema.make({
      ...reservationData,
      date: Temporal.Now.zonedDateTimeISO(
        workspaceSiteConstants.location.timeZone
      )
        .toPlainDate()
        .add({ days: 1 })
        .toString(),
    });
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-366e-7be4-8fc8-a79772eb4b33",
      payStateToken: buildPayStateToken({
        orderId: "0198c1a2-366e-7be4-8fc8-a79772eb4b33",
        reservation: nearTermReservation,
      }),
    });

    await Effect.runPromise(harness.effect);

    expect(harness.recordLegalEvidence).toHaveBeenCalledWith([
      expect.objectContaining({
        evidence: expect.objectContaining({
          documentKey: "termsAndConditions",
          acknowledgements: {
            earlyPerformanceConsent: true,
          },
        }),
      }),
      expect.objectContaining({
        evidence: expect.objectContaining({
          documentKey: "operatingRules",
        }),
      }),
    ]);
    const recorded = harness.recordLegalEvidence.mock.calls[0]?.[0];
    expect(recorded?.[1]).not.toHaveProperty("evidence.acknowledgements");
    expect(harness.createHostedPaymentPage).toHaveBeenCalled();
  });

  test("prefills Nexi with a de-DE Pay state's phone read in Germany", async () => {
    const germanReservation = normalizedCoworkReservationOrderSchema.make({
      ...reservationData,
      phone: "0151 23456789",
      date: Temporal.Now.zonedDateTimeISO(
        workspaceSiteConstants.location.timeZone
      )
        .toPlainDate()
        .add({ days: 1 })
        .toString(),
    });
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-2fda-7a0c-8ffc-662241a053c3",
      locale: "de-DE",
      payStateToken: buildPayStateToken({
        orderId: "0198c1a2-2fda-7a0c-8ffc-662241a053c3",
        locale: "de-DE",
        reservation: germanReservation,
      }),
    });

    await Effect.runPromise(harness.effect);

    expect(harness.createHostedPaymentPage).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: expect.objectContaining({
          mobilePhone: {
            countryCallingCode: "49",
            nationalNumber: "15123456789",
          },
        }),
      })
    );
  });

  test("creates the attempt before attaching the hosted payment page", async () => {
    const events: string[] = [];
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-c605-7550-8016-ede1ef402d00",
      createHostedPaymentPage: mock(() => {
        events.push("provider-created");
        return Effect.succeed({
          securityToken: "provider-security-token",
          hostedPage: "https://payments.example/hosted",
        });
      }),
    });
    harness.createPendingProviderAttempt.mockImplementation((input) => {
      events.push("attempt-created");
      return Effect.succeed(
        makeAttempt({
          id: "attempt-reservation-provider-inputs",
          orderId: input.orderId,
        })
      );
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "redirect",
      redirectUrl: "https://payments.example/hosted",
    });
    expect(events).toEqual(["attempt-created", "provider-created"]);
  });

  describe("log annotations", () => {
    const captureAnnotations = <A, E>(
      effect: Effect.Effect<A, E>,
      forMessage?: string
    ) => {
      const annotations: LogAnnotations[] = [];
      const logger = Logger.make(({ fiber, message }) => {
        if (forMessage && String(message) !== forMessage) return;
        annotations.push({
          ...fiber.getRef(References.CurrentLogAnnotations),
        });
      });
      return Effect.runPromise(
        effect.pipe(
          Effect.provideService(References.MinimumLogLevel, "All"),
          Effect.provide(Logger.layer([logger]))
        )
      ).then(() => annotations);
    };

    const recordKeys = [
      "attempt",
      "activePaymentAttempt",
      "hostedPaymentPage",
      "quote",
      "acceptedQuote",
    ];

    test("name a new attempt by its identifiers, never its record or hosted page", async () => {
      const harness = await createCheckoutHarness({
        orderId: "0198c1a2-71df-77f8-81ae-239f5f6ac5cf",
        createHostedPaymentPage: mock(() =>
          Effect.succeed({
            securityToken: "provider-security-token",
            hostedPage: "https://payments.example/hosted",
          })
        ),
      });
      harness.createPendingProviderAttempt.mockImplementation((input) =>
        Effect.succeed(
          makeAttempt({
            id: "attempt-annotated",
            orderId: input.orderId,
          })
        )
      );

      const annotations = await captureAnnotations(harness.effect);

      expectScalarLogAnnotations(annotations);

      for (const row of annotations) {
        for (const key of recordKeys) expect(row).not.toHaveProperty(key);
        const serialized = JSON.stringify(row);
        expect(serialized).not.toContain("provider-security-token");
        expect(serialized).not.toContain("https://payments.example/hosted");
      }
      expect(annotations).toContainEqual(
        expect.objectContaining({
          paymentAttemptId: "attempt-annotated",
          paymentAttemptState: "created",
        })
      );
    });

    test("logs the encoded amount and sandbox currency on Nexi creation", async () => {
      const harness = await createCheckoutHarness({
        orderId: "0198c1a2-fe36-79c9-8644-d2d9220d2d74",
      });
      const rows = await captureAnnotations(
        harness.effect.pipe(
          withEnvironment({
            NEXI_API_ORIGIN: "https://xpaysandbox.nexigroup.com",
            NEXI_CHECKOUT_CURRENCY_OVERRIDE: "EUR",
          })
        ),
        "Nexi hosted payment page creation started"
      );
      expect(rows).toEqual([
        expect.objectContaining({ nexiAmount: "53000", nexiCurrency: "EUR" }),
      ]);
    });

    test("name a reused active attempt by its identifiers, never its record", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-98c7-7cca-8e8a-4efa31f08fc1"
      );
      const activeAttempt = makeAttempt({
        id: "active-attempt-annotated",
        orderId,
        state: "pending",
        securityToken: "active-security-token",
        providerRedirectUrl: "https://payments.example/existing",
      });
      const harness = await createCheckoutHarness({
        orderId,
        activeAttempt,
        reservationOverrides: {
          activePaymentAttemptId: activeAttempt.id,
          paymentState: "pending",
        },
      });

      const annotations = await captureAnnotations(harness.effect);

      expectScalarLogAnnotations(annotations);

      for (const row of annotations) {
        for (const key of recordKeys) expect(row).not.toHaveProperty(key);
        const serialized = JSON.stringify(row);
        expect(serialized).not.toContain("active-security-token");
        expect(serialized).not.toContain("https://payments.example/existing");
      }
      expect(annotations).toContainEqual(
        expect.objectContaining({
          paymentAttemptId: "active-attempt-annotated",
          paymentAttemptState: "pending",
        })
      );
    });
  });

  test("stores the app a new hosted payment returns to before creating it", async () => {
    const events: string[] = [];
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-7bda-738d-895a-69b662715f25",
      returnTarget: "native-app",
      createHostedPaymentPage: mock(() => {
        events.push("provider-created");
        return Effect.succeed({
          securityToken: "provider-security-token",
          hostedPage: "https://payments.example/hosted",
        });
      }),
    });
    harness.recordPaymentReturnTarget.mockImplementation(() =>
      Effect.sync(() => {
        events.push("target-recorded");
      })
    );

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "redirect",
      redirectUrl: "https://payments.example/hosted",
      statusUrl:
        "/en-US/reservation/status/0198c1a2-7bda-738d-895a-69b662715f25",
    });
    expect(harness.recordPaymentReturnTarget.mock.calls).toEqual([
      [
        {
          id: "0198c1a2-7bda-738d-895a-69b662715f25",
          paymentReturnTarget: "native-app",
        },
      ],
    ]);
    expect(events).toEqual(["target-recorded", "provider-created"]);
  });

  test("clears the stored app of a hosted payment a site submission starts", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-91a0-7bc8-8c0a-3e962edbcab0",
    });

    await Effect.runPromise(harness.effect);

    expect(harness.recordPaymentReturnTarget.mock.calls).toEqual([
      [
        {
          id: "0198c1a2-91a0-7bc8-8c0a-3e962edbcab0",
          paymentReturnTarget: undefined,
        },
      ],
    ]);
  });

  test("does not start a hosted payment whose return target could not be stored", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-413a-7493-8949-6ad4d4b00582",
      returnTarget: "web-app",
    });
    harness.recordPaymentReturnTarget.mockImplementation(() =>
      Effect.fail(
        new EffectDrizzleQueryError({
          query: "update",
          params: [],
          cause: new Error("synthetic outage"),
        })
      )
    );

    const failure = await Effect.runPromise(Effect.flip(harness.effect));

    expect(failure).toMatchObject({
      _tag: "CheckoutError",
      code: "checkout_failed",
    });
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  describe("within the pay submit deadline", () => {
    const createSlowProviderHarness = async (
      orderId: string,
      hostedPageDuration: Duration.Input = "26 seconds"
    ) => {
      const harness = await createCheckoutHarness({
        orderId,
        createHostedPaymentPage: mock(() =>
          Effect.sleep(hostedPageDuration).pipe(
            Effect.as({
              securityToken: "provider-security-token",
              hostedPage: "https://payments.example/hosted",
            })
          )
        ),
      });
      harness.updateReservation.mockImplementation(() =>
        Effect.sleep("20 seconds")
      );
      return harness;
    };

    const submitWithinDeadline = async <A, E>(
      effect: Effect.Effect<A, E>,
      deploymentEnvironment: "preview" | "production"
    ) => {
      const { withActionDeadline } = await import(
        "@/shared/backend/workspace-action"
      );
      return await effect.pipe(
        withActionDeadline(
          getCheckoutSubmitDeadline(
            deploymentEnvironment,
            dotyposApiTimeoutDefaultMilliseconds
          )
        ),
        Effect.exit,
        withInstantSleeps,
        Effect.runPromise
      );
    };

    test("completes a slow Dotypos update followed by a slow sandbox hosted page", async () => {
      const harness = await createSlowProviderHarness(
        "0198c1a2-ab83-7565-8b21-059af9816b5c"
      );

      const exit = await submitWithinDeadline(harness.effect, "preview");

      expect(exit).toMatchObject({
        _tag: "Success",
        value: {
          status: "redirect",
          redirectUrl: "https://payments.example/hosted",
        },
      });
      expect(harness.attachHostedPaymentPage).toHaveBeenCalled();
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
    });

    test("attaches a hosted page that finishes after the deadline passes", async () => {
      // 20 seconds of Dotypos and 48 of Nexi outlast the production
      // deadline of about 66 seconds.
      const harness = await createSlowProviderHarness(
        "0198c1a2-a926-7ba0-8d60-9cf4556f5b00",
        "48 seconds"
      );

      const exit = await submitWithinDeadline(harness.effect, "production");

      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [{ error: { _tag: "WorkspaceActionTimeout" } }],
        },
      });
      expect(harness.attachHostedPaymentPage).toHaveBeenCalledWith({
        id: "attempt-0198c1a2-a926-7ba0-8d60-9cf4556f5b00",
        securityToken: "provider-security-token",
        providerRedirectUrl: "https://payments.example/hosted",
      });
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
    });
  });

  describe.each([
    // The discount affirmation succeeds only on its Calendar retry, between
    // live guards, a Dotypos note, and a hosted page that are slow but within
    // their own timeouts; together they just outlast the pay submit deadline
    // from before Calendar retries.
    ["production", "6 seconds", "20 seconds", "4 seconds"],
    ["preview", "2 seconds", "20 seconds", "17 seconds"],
  ] as const)(
    "in %s, with a Calendar load that succeeds on its retry",
    (deploymentEnvironment, liveGuardDuration, noteDuration, hostedPageDuration) => {
      const createCalendarRetryHarness = async (orderId: string) => {
        const harness = await createCheckoutHarness({
          orderId,
          liveGuardDuration,
          affirm: mock(() =>
            Effect.sleep(
              getSlowestSuccessfulCalendarLoad(deploymentEnvironment)
            ).pipe(
              Effect.as({
                quote: buildCoworkReservationQuote(reservationData),
                commitment: emptyCommitment,
              })
            )
          ),
          createHostedPaymentPage: mock(() =>
            Effect.sleep(hostedPageDuration).pipe(
              Effect.as({
                securityToken: "provider-security-token",
                hostedPage: "https://payments.example/hosted",
              })
            )
          ),
        });
        harness.updateReservation.mockImplementation(() =>
          Effect.sleep(noteDuration)
        );
        return harness;
      };

      const submitWithin = async <A, E>(
        effect: Effect.Effect<A, E>,
        includeCalendarBudget: boolean
      ) => {
        const { withActionDeadline } = await import(
          "@/shared/backend/workspace-action"
        );
        return await effect.pipe(
          withActionDeadline(
            includeCalendarBudget
              ? getCheckoutSubmitDeadline(
                  deploymentEnvironment,
                  dotyposApiTimeoutDefaultMilliseconds
                )
              : // The deadline before Calendar retries: one Dotypos request,
                // one Nexi request, and 10 seconds of other work.
                Duration.sum(
                  Duration.sum(
                    Duration.millis(dotyposApiTimeoutDefaultMilliseconds),
                    Duration.millis(
                      getNexiRequestTimeoutMilliseconds(deploymentEnvironment)
                    )
                  ),
                  Duration.seconds(10)
                )
          ),
          Effect.exit,
          withInstantSleeps,
          Effect.runPromise
        );
      };

      test("starts the hosted payment within the pay submit deadline", async () => {
        const harness = await createCalendarRetryHarness(
          `0198c1a2-3b4c-7d5e-8f90-a1000000000${deploymentEnvironment === "production" ? 1 : 2}`
        );

        const exit = await submitWithin(harness.effect, true);

        expect(exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "redirect",
            redirectUrl: "https://payments.example/hosted",
          },
        });
      });

      test("would be interrupted without the Calendar retry budget", async () => {
        const harness = await createCalendarRetryHarness(
          `0198c1a2-3b4c-7d5e-8f90-a2000000000${deploymentEnvironment === "production" ? 1 : 2}`
        );

        const exit = await submitWithin(harness.effect, false);

        expect(exit).toMatchObject({
          _tag: "Failure",
          cause: {
            reasons: [{ error: { _tag: "WorkspaceActionTimeout" } }],
          },
        });
      });
    }
  );

  test("redirects a reusable active attempt before discount affirmation and note refresh", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-f770-7934-8b90-d149e22ea3d7"
    );
    const activeAttempt = makeAttempt({
      id: "active-attempt",
      orderId,
      state: "pending",
      securityToken: "active-security-token",
      providerRedirectUrl: "https://payments.example/existing",
    });
    const harness = await createCheckoutHarness({
      orderId,
      activeAttempt,
      resumeNow: testInstant("2026-06-01T10:01:00Z"),
      changedKeys: {
        sectionKeys: ["order", "total"],
        itemKeys: ["product:cowork:reserved-desk"],
      },
      reservationOverrides: {
        activePaymentAttemptId: activeAttempt.id,
        paymentState: "pending",
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-f770-7934-8b90-d149e22ea3d7"
      ),
      redirectUrl: "https://payments.example/existing",
      statusUrl:
        "/en-US/reservation/status/0198c1a2-f770-7934-8b90-d149e22ea3d7",
    });
    expect(harness.findAttempt).toHaveBeenCalledWith(activeAttempt.id);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    expect(harness.recordPaymentReturnTarget.mock.calls).toEqual([
      [{ id: orderId, paymentReturnTarget: undefined }],
    ]);
  });

  test("points a reused hosted payment's return at the app that submitted last", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-66d6-7998-8d99-4aadce3bb967"
    );
    const activeAttempt = makeAttempt({
      id: "active-attempt",
      orderId,
      state: "pending",
      securityToken: "active-security-token",
      providerRedirectUrl: "https://payments.example/existing",
    });
    const harness = await createCheckoutHarness({
      orderId,
      activeAttempt,
      resumeNow: testInstant("2026-06-01T10:01:00Z"),
      returnTarget: "native-app",
      reservationOverrides: {
        activePaymentAttemptId: activeAttempt.id,
        paymentState: "pending",
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "redirect",
      redirectUrl: "https://payments.example/existing",
    });
    expect(harness.recordPaymentReturnTarget.mock.calls).toEqual([
      [{ id: orderId, paymentReturnTarget: "native-app" }],
    ]);
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("does not reuse an active attempt whose amount differs from the signed summary", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-b2de-7213-8b47-9f2c0c488244"
    );
    const activeAttempt = makeAttempt({
      id: "active-attempt",
      orderId,
      state: "pending",
      securityToken: "active-security-token",
      providerRedirectUrl: "https://payments.example/existing",
    });
    const harness = await createCheckoutHarness({
      orderId,
      acceptedQuote: buildCoworkReservationQuote(reservationData, {
        discountQuote: discountedQuote,
      }),
      activeAttempt,
      reservationOverrides: {
        activePaymentAttemptId: activeAttempt.id,
        paymentState: "pending",
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({ status: "in_progress" });
    expect(harness.findAttempt).toHaveBeenCalledWith(activeAttempt.id);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("returns the existing pricing change for a review-required state before provider work", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-5f08-766e-82c9-40bd85696fb3",
      changedKeys: {
        sectionKeys: ["order", "total"],
        itemKeys: ["product:cowork:reserved-desk"],
      },
    });

    const result = await Effect.runPromise(harness.effect);
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    // Before toMatchObject: Bun swaps matched fields for their matchers.
    expectFreshPayStateFromOneSeal(result);

    expect(result).toMatchObject({
      status: "pricing_changed",
      changedKeys: {
        sectionKeys: ["order", "total"],
        itemKeys: ["product:cowork:reserved-desk"],
      },
      freshSummary: expect.any(Object),
      freshPayUrl: expect.stringContaining("/en-US/checkout/pay?payState="),
    });
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("rejects checkout without legal consent before reading the reservation", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-700a-7a21-8c7d-f126a26173cb",
      legalConsent: false,
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "legal_consent_required",
    });
    expect(harness.confirm).not.toHaveBeenCalled();
    expect(harness.affirm).not.toHaveBeenCalled();
  });

  test("asks for legal consent before a pending price review", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-b897-7479-87b3-8f0721d515df",
      legalConsent: false,
      changedKeys: {
        sectionKeys: ["total"],
        itemKeys: ["total:final"],
      },
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "legal_consent_required",
    });
    expect(harness.confirm).not.toHaveBeenCalled();
  });

  test.each([
    "not_current",
    "not_held",
    "expired",
    "missing_dotypos_reservation",
    "dotypos_not_pending",
  ] satisfies readonly CheckoutUnavailableReason[])(
    "reports checkout in progress without pricing or provider work when an unpaid order's checkout is unavailable (%s)",
    async (reason) => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-bfd5-7f50-81c4-9a4059801557"
      );
      const harness = await createCheckoutHarness({
        orderId,
        confirm: mock(() =>
          Effect.fail(
            new CheckoutUnavailableError({
              orderId,
              reason,
              restartKind: "cowork",
            })
          )
        ),
      });

      const result = await Effect.runPromise(harness.effect);

      expect(result).toEqual({ status: "in_progress" });
      expect(harness.fulfillPaidOrder).not.toHaveBeenCalled();
      expect(harness.findAttempt).not.toHaveBeenCalled();
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    }
  );

  test.each([
    [
      "Dotypos",
      new DotyposUnavailable({
        operation: "getReservationStatus",
        request: "reservation.status",
        reason: "transport",
      }),
    ],
    [
      "the database",
      new EffectDrizzleQueryError({
        query: "select synthetic",
        params: [],
        cause: new Error("synthetic connection refused"),
      }),
    ],
  ])(
    "starts no payment while %s can't confirm the reservation",
    async (_case, failure) => {
      const harness = await createCheckoutHarness({
        orderId: "0198c1a2-7d11-7a52-9c36-51f0a9de4b10",
        confirm: mock(() => Effect.fail(failure)),
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        code: "checkout_failed",
      });
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
      expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    }
  );

  test.each([
    { name: "a security token", securityToken: null },
    { name: "a provider redirect", providerRedirectUrl: null },
  ])(
    "keeps checkout in progress for a live active attempt without $name",
    async (attemptOverrides) => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-036c-72a8-822b-a9bc0a512336"
      );
      const activeAttempt = makeAttempt({
        id: "active-attempt",
        orderId,
        state: "created",
        securityToken: "active-security-token",
        providerRedirectUrl: "https://payments.example/existing",
        ...attemptOverrides,
      });
      const harness = await createCheckoutHarness({
        orderId,
        activeAttempt,
        reservationOverrides: {
          activePaymentAttemptId: activeAttempt.id,
          paymentState: "pending",
        },
      });

      const result = await Effect.runPromise(harness.effect);

      expect(result).toEqual({ status: "in_progress" });
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    }
  );

  test.each([
    {
      name: "an active attempt that has ended",
      activeAttempt: makeAttempt({
        id: "active-attempt",
        orderId: "0198c1a2-2412-7ef6-88b8-c5ff7ed917d6",
        state: "failed",
        securityToken: "active-security-token",
        providerRedirectUrl: "https://payments.example/existing",
      }),
    },
    { name: "an active attempt that is gone", activeAttempt: null },
  ])("starts a new provider session after $name", async ({ activeAttempt }) => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-2412-7ef6-88b8-c5ff7ed917d6",
      activeAttempt,
      reservationOverrides: {
        activePaymentAttemptId: paymentAttemptIdSchema.make("active-attempt"),
        paymentState: activeAttempt?.state === "failed" ? "failed" : "pending",
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(harness.findAttempt).toHaveBeenCalledWith("active-attempt");
    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-2412-7ef6-88b8-c5ff7ed917d6"
      ),
      redirectUrl: "https://payments.example/hosted",
      statusUrl:
        "/en-US/reservation/status/0198c1a2-2412-7ef6-88b8-c5ff7ed917d6",
    });
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
  });

  test("decides again under the account lock before it records the evidence and starts the payment", async () => {
    const lockProbe = { held: false };
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-36a5-7e6c-8fb3-b1ef8f99dc00",
      accountAuthority: { session: {}, lockProbe },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("redirect");
    expect(harness.rereadUnderAccountLock).toEqual([true]);
    expect(harness.accountEvents).toContain("account-lock-acquired");
    expect(harness.recordLegalEvidence).toHaveBeenCalledTimes(1);
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
  });

  test("returns the payment another submission started while this one waited for the account lock, without new evidence or a second payment", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-1151-7b43-89a4-635edfb15cdb"
    );
    const concurrentAttempt = makeAttempt({
      id: "concurrent-attempt",
      orderId,
      state: "pending",
      securityToken: "concurrent-security-token",
      providerRedirectUrl: "https://payments.example/concurrent",
    });
    const harness = await createCheckoutHarness({
      orderId,
      activeAttempt: concurrentAttempt,
      resumeNow: testInstant("2026-06-01T10:01:00Z"),
      lockedReservationOverrides: {
        activePaymentAttemptId: concurrentAttempt.id,
        paymentState: "pending",
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId,
      redirectUrl: "https://payments.example/concurrent",
      statusUrl: `/en-US/reservation/status/${orderId}`,
    });
    expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    expect(harness.updateReservationDetails).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("fails a Pay state for another locale without reading its reservation", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-91dc-7a36-8f13-467b50a29348"
    );
    const harness = await createCheckoutHarness({
      orderId,
      locale: "en-US",
      payStateToken: buildPayStateToken({ orderId, locale: "cs-CZ" }),
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "checkout_failed",
    });
    expect(harness.confirm).not.toHaveBeenCalled();
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
  });

  test("affirms the accepted discounts with the checkout locale, stored customer, and encrypted code", async () => {
    const submittedCode = canonicalCode("CANONICAL-SECRET-CODE");
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-a06e-7b48-84d2-424d6d256720"
    );
    const acceptedQuote = buildCoworkReservationQuote(reservationData);
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: undiscountedQuote,
        }),
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId,
      locale: "cs-CZ",
      acceptedQuote,
      submittedCode,
      affirm,
    });

    const token = buildPayStateToken({
      orderId,
      quote: acceptedQuote,
      submittedCode,
    });
    expect(token).not.toContain(submittedCode);

    await Effect.runPromise(harness.effect);

    expect(affirm).toHaveBeenCalledTimes(1);
    expect(affirm).toHaveBeenCalledWith(
      expect.objectContaining({
        reservation: expect.objectContaining(reservationData),
        dotyposCustomerId: "stored-dotypos-customer-id",
        locale: "cs-CZ",
        submittedCode,
        quote: acceptedQuote,
        bookedAt: Temporal.Instant.from(payStateBookedAt),
      })
    );
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: money(53_000),
        commitment: emptyCommitment,
      })
    );
    expect(harness.createHostedPaymentPage).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: "53000",
        currency: "EUR",
        customer: {
          id: "stored-dotypos-customer-id",
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          mobilePhone: {
            countryCallingCode: "420",
            nationalNumber: "777777777",
          },
        },
        resultUrl:
          "http://deskohub.test/cs-CZ/checkout/pay/return/0198c1a2-a06e-7b48-84d2-424d6d256720",
        cancelUrl:
          "http://deskohub.test/cs-CZ/checkout/pay/return/0198c1a2-a06e-7b48-84d2-424d6d256720?outcome=cancelled",
      })
    );
  });

  test("does not apply the sandbox currency override to a lookalike hostname", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-b057-7319-8deb-004e8e44f2e8",
    });

    await Effect.runPromise(
      harness.effect.pipe(
        withEnvironment({
          NEXI_API_ORIGIN:
            "https://xpaysandbox.nexigroup.com.attacker.example/api",
          NEXI_CHECKOUT_CURRENCY_OVERRIDE: "EUR",
        })
      )
    );

    expect(harness.createPendingProviderAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: expect.objectContaining({ currency: "CZK" }),
      })
    );
    expect(harness.createHostedPaymentPage).toHaveBeenCalledWith(
      expect.objectContaining({ currency: "CZK" })
    );
  });

  test("completes a zero-total checkout internally without preparing Nexi", async () => {
    const acceptedQuote = buildCoworkReservationQuote(zeroTotalReservation, {
      discountQuote: zeroTotalQuote,
    });
    const affirm = mock(() =>
      Effect.succeed({
        quote: acceptedQuote,
        commitment: fullyDiscountedCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-798d-74a9-84a7-0f1bc035ccf0",
      acceptedQuote,
      affirm,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-798d-74a9-84a7-0f1bc035ccf0"
      ),
      redirectUrl:
        "/en-US/reservation/status/0198c1a2-798d-74a9-84a7-0f1bc035ccf0?outcome=success",
      paid: true,
    });
    expect(harness.completeInternalPayment).toHaveBeenCalledWith({
      orderId: "0198c1a2-798d-74a9-84a7-0f1bc035ccf0",
      amount: money(0),
      commitment: fullyDiscountedCommitment,
      locale: "en-US",
      accountingSnapshot: expect.objectContaining({
        workspaceReservationId: "0198c1a2-798d-74a9-84a7-0f1bc035ccf0",
        buyer: { kind: "person", legalName: "Ada Lovelace" },
        billing: { purpose: "personal", invoice: "none" },
        delivery: { email: testEmailAddressForAda },
      }),
    });
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    expect(harness.attachHostedPaymentPage).not.toHaveBeenCalled();
    expect(harness.fulfillPaidOrder).toHaveBeenCalledWith(
      "0198c1a2-798d-74a9-84a7-0f1bc035ccf0"
    );
    expect(harness.analyticsEvents).toContainEqual(
      expect.objectContaining({
        event: "payment completed",
        properties: expect.objectContaining({
          provider: "internal",
          revenue: 0,
        }),
      })
    );
  });

  test("does not complete an internal payment when the live hold changes after checkout preparation", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-29c2-7a90-87ec-2d910d7d9f83"
    );
    let validationCount = 0;
    const confirm = mock(() => {
      validationCount += 1;
      return validationCount === 1
        ? Effect.succeed(makeReservation(orderId))
        : Effect.fail(
            new CheckoutUnavailableError({
              orderId,
              reason: "dotypos_not_pending",
              restartKind: "cowork",
            })
          );
    });
    const acceptedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: fullyDiscountedQuote,
    });
    const harness = await createCheckoutHarness({
      orderId,
      acceptedQuote,
      affirm: mock(() =>
        Effect.succeed({
          quote: acceptedQuote,
          commitment: fullyDiscountedCommitment,
        })
      ),
      confirm,
    });

    const result = await Effect.runPromise(harness.effect.pipe(Effect.result));

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") {
      throw new Error("Expected the invalid live hold to reject checkout");
    }
    expect(result.failure._tag).toBe("CheckoutError");
    if (!(result.failure instanceof CheckoutError)) {
      throw new Error("Expected a checkout error.");
    }
    expect(result.failure.cause).toMatchObject({
      _tag: "CheckoutUnavailableError",
      orderId,
      reason: "dotypos_not_pending",
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("keeps an internal payment completed when fulfillment fails", async () => {
    const acceptedQuote = buildCoworkReservationQuote(zeroTotalReservation, {
      discountQuote: zeroTotalQuote,
    });
    const affirm = mock(() =>
      Effect.succeed({
        quote: acceptedQuote,
        commitment: fullyDiscountedCommitment,
      })
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-8a82-7b72-86f9-80df612b1338"
    );
    const fulfillPaidOrder = mock(() =>
      Effect.fail(
        new WorkspacePaidFulfillmentError({
          orderId: workspaceReservationIdSchema.make(orderId),
          failureCode: "invoice_processing_failed",
          message: "Fulfillment failed after payment committed.",
        })
      )
    );
    const harness = await createCheckoutHarness({
      orderId,
      acceptedQuote,
      affirm,
      run: fulfillPaidOrder,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("redirect");
    expect(harness.completeInternalPayment).toHaveBeenCalledTimes(1);
    expect(fulfillPaidOrder).toHaveBeenCalledTimes(1);
  });

  test("returns an already-paid checkout status and retries fulfillment idempotently", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-ebb8-74e3-8fa2-76f32e5aed72",
      reservationOverrides: {
        paymentState: "paid",
        paidAt: testInstant(),
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-ebb8-74e3-8fa2-76f32e5aed72"
      ),
      redirectUrl:
        "/en-US/reservation/status/0198c1a2-ebb8-74e3-8fa2-76f32e5aed72?outcome=success",
      paid: true,
    });
    expect(harness.fulfillPaidOrder).toHaveBeenCalledWith(
      "0198c1a2-ebb8-74e3-8fa2-76f32e5aed72"
    );
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("recovers an already-paid checkout after early-performance consent becomes required", async () => {
    const nearTermReservation = normalizedCoworkReservationOrderSchema.make({
      ...reservationData,
      date: Temporal.Now.zonedDateTimeISO(
        workspaceSiteConstants.location.timeZone
      )
        .toPlainDate()
        .add({ days: 1 })
        .toString(),
    });
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-a219-7f3f-8046-772dc5b1327d"
    );
    const harness = await createCheckoutHarness({
      orderId,
      earlyPerformanceConsent: false,
      payStateToken: buildPayStateToken({
        orderId,
        reservation: nearTermReservation,
      }),
      reservationOverrides: {
        paymentState: "paid",
        paidAt: testInstant(),
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: orderId,
      redirectUrl: `/en-US/reservation/status/${orderId}?outcome=success`,
      paid: true,
    });
    expect(harness.fulfillPaidOrder).toHaveBeenCalledWith(orderId);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("leads a resubmitted Pay state for an order paid meanwhile to its completed checkout", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-cd20-7caf-8be4-a6f459d2c7dd"
    );
    const confirm = mock(() =>
      Effect.fail(
        new CheckoutUnavailableError({
          orderId,
          reason: "dotypos_not_pending",
          restartKind: "cowork",
          paidOrderId: orderId,
        })
      )
    );
    const harness = await createCheckoutHarness({ orderId, confirm });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId,
      redirectUrl: `/en-US/reservation/status/${orderId}?outcome=success`,
      paid: true,
    });
    expect(harness.fulfillPaidOrder).toHaveBeenCalledWith(orderId);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("affirms meeting-room discounts and returns a fresh state when pricing changes", async () => {
    const submittedCode = canonicalCode("ROOM50");
    const requestedCode = canonicalCode("CAMPAIGN10");
    const meetingRoomApplication = {
      ...application,
      subtotalBefore: money(98_000),
      amount: money(10_000),
      subtotalAfter: money(88_000),
    };
    const acceptedDiscountQuote: DiscountQuote = {
      product: {
        kind: "meeting-room",
        duration: { unit: "hour", amount: 4 },
      },
      discountableSubtotal: money(98_000),
      discounts: [meetingRoomApplication],
      totalDiscount: money(10_000),
      discountedSubtotal: money(88_000),
    };
    const freshDiscountQuote: DiscountQuote = {
      ...acceptedDiscountQuote,
      discounts: [
        {
          ...meetingRoomApplication,
          amount: money(20_000),
          subtotalAfter: money(78_000),
        },
      ],
      totalDiscount: money(20_000),
      discountedSubtotal: money(78_000),
    };
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildMeetingRoomQuote(freshDiscountQuote),
        commitment: emptyCommitment,
      })
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-f3e0-7a84-80ef-fe152a064ba5"
    );
    const checkoutSessionId = checkoutSessionIdSchema.make(
      "meeting-room-session-id"
    );
    const acceptedQuote = buildMeetingRoomQuote(acceptedDiscountQuote);
    const harness = await createCheckoutHarness({
      orderId,
      payStateToken: buildMeetingRoomPayStateToken({
        orderId,
        checkoutSessionId,
        quote: acceptedQuote,
        submittedCode,
        requestedDiscountCode: requestedCode,
      }),
      affirm,
      reservationOverrides: {
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "meeting-room" },
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(affirm).toHaveBeenCalledWith(
      expect.objectContaining({
        reservation: meetingRoomReservationData,
        dotyposCustomerId: "stored-dotypos-customer-id",
        locale: "en-US",
        submittedCode,
        quote: acceptedQuote,
      })
    );
    expect(result.status).toBe("pricing_changed");
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    expect(result.changedKeys).toEqual({
      sectionKeys: ["order", "total"],
      itemKeys: ["product:meeting-room:hour:4", "total:final"],
    });
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.reservation.kind).toBe("meeting-room");
    expect(freshState.checkoutSessionId).toBe(checkoutSessionId);
    expect(freshState.submittedCode).toBe(submittedCode);
    expect(freshState.submittedCodeDiscountId).toBe(application.discount.id);
    expect(freshState.requestedDiscountCode).toBe(requestedCode);
  });

  test("allows payment for a started whole day before its end", async () => {
    const wholeDayReservation = buildStartedWholeDayReservation();
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-df82-7c08-82d5-e86e91799583"
    );
    const quote = buildMeetingRoomQuote(undefined, wholeDayReservation);
    const affirm = mock(() =>
      Effect.succeed({
        quote,
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId,
      payStateToken: buildMeetingRoomPayStateToken({
        orderId,
        reservation: wholeDayReservation,
        quote,
      }),
      affirm,
      reservationOverrides: {
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "meeting-room" },
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: orderId,
      redirectUrl: "https://payments.example/hosted",
      statusUrl: `/en-US/reservation/status/${orderId}`,
    });
    expect(harness.confirm).toHaveBeenCalled();
    expect(harness.affirm).toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).toHaveBeenCalled();
  });

  test("rejects payment after a meeting-room reservation ends", async () => {
    const endedReservation = buildEndedMeetingRoomReservation();
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-43f9-7d31-84e8-9e8bab70f867"
    );
    const quote = buildMeetingRoomQuote(undefined, endedReservation);
    const harness = await createCheckoutHarness({
      orderId,
      payStateToken: buildMeetingRoomPayStateToken({
        orderId,
        reservation: endedReservation,
        quote,
      }),
      affirm: mock(() =>
        Effect.succeed({
          quote,
          commitment: emptyCommitment,
        })
      ),
      reservationOverrides: {
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "meeting-room" },
      },
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "meeting_room_reservation_ended",
    });
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("rejects payment after an office reservation ends", async () => {
    const endedReservation = buildEndedOfficeReservation();
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-d9f9-7fb3-81ef-5236d54eaf1f"
    );
    const harness = await createCheckoutHarness({
      orderId,
      payStateToken: buildOfficePayStateToken({
        orderId,
        reservation: endedReservation,
      }),
      reservationOverrides: {
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "office" },
      },
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "office_reservation_ended",
    });
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("rejects a new Reserved Desk payment at midnight after the reserved day", async () => {
    const originalNow = Temporal.Now.instant;
    // Prague midnight starting 2099-06-11: the exclusive end of the day
    // reserved for 2099-06-10. Exactly midnight is rejected.
    Temporal.Now.instant = () => Temporal.Instant.from("2099-06-10T22:00:00Z");
    const endedReservation = buildSaleableCoworkReservation(
      "reserved-desk",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-5d46-7561-87a7-cc0c3ce7ee08"
    );

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation: endedReservation,
        }),
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        code: "cowork_reservation_ended",
        message: "Reserved Desk reservation day has already ended.",
      });
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("allows a new Reserved Desk payment just before next-day midnight", async () => {
    const originalNow = Temporal.Now.instant;
    Temporal.Now.instant = () => Temporal.Instant.from("2099-06-10T21:59:59Z");
    const reservation = buildSaleableCoworkReservation(
      "reserved-desk",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-a23b-70bf-809c-e604edc96e04"
    );

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation,
        }),
      });

      const result = await Effect.runPromise(harness.effect);

      expect(result).toEqual({
        status: "redirect",
        orderId: orderId,
        redirectUrl: "https://payments.example/hosted",
        statusUrl: `/en-US/reservation/status/${orderId}`,
      });
      expect(harness.createPendingProviderAttempt).toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("rejects a new Open Space payment once its day ends at midnight", async () => {
    const originalNow = Temporal.Now.instant;
    // The next Prague midnight is the exclusive Open Space end.
    Temporal.Now.instant = () => Temporal.Instant.from("2099-06-10T22:00:00Z");
    const endedReservation = buildSaleableCoworkReservation(
      "open-space",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-9f8d-7d9e-878a-35285311e01d"
    );

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation: endedReservation,
        }),
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        code: "cowork_reservation_ended",
        message: "Open Space reservation day has already ended.",
      });
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("reuses an active provider session after the Reserved Desk day ends", async () => {
    const originalNow = Temporal.Now.instant;
    Temporal.Now.instant = () => Temporal.Instant.from("2099-06-10T22:00:00Z");
    const endedReservation = buildSaleableCoworkReservation(
      "reserved-desk",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-1007-7650-822c-f201567a4052"
    );
    const activeAttempt = {
      ...makeAttempt({
        id: "cowork-active-attempt",
        orderId,
        state: "pending",
        securityToken: "active-security-token",
        providerRedirectUrl: "https://payments.example/existing",
      }),
      amount: money(53_000),
    };

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation: endedReservation,
        }),
        activeAttempt,
        resumeNow: testInstant("2026-06-01T10:01:00Z"),
        reservationOverrides: {
          activePaymentAttemptId: activeAttempt.id,
          paymentState: "pending",
        },
      });

      const result = await Effect.runPromise(harness.effect);

      // Reuse is consulted before the end guard: the matching provider
      // session is returned even though the reserved day has ended.
      expect(result).toEqual({
        status: "redirect",
        orderId: orderId,
        redirectUrl: "https://payments.example/existing",
        statusUrl: `/en-US/reservation/status/${orderId}`,
      });
      expect(harness.findAttempt).toHaveBeenCalledWith(activeAttempt.id);
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("rechecks the cowork day end immediately before starting payment", async () => {
    const originalNow = Temporal.Now.instant;
    let now = Temporal.Instant.from("2099-06-10T21:59:59Z");
    Temporal.Now.instant = () => now;
    const reservation = buildSaleableCoworkReservation(
      "reserved-desk",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-e669-7a55-8561-6124c9c20348"
    );
    const affirm = mock(() => {
      now = Temporal.Instant.from("2099-06-10T22:00:00Z");
      return Effect.succeed({
        quote: buildCoworkReservationQuote(reservation),
        commitment: emptyCommitment,
      });
    });

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation,
        }),
        affirm,
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        message: "Reserved Desk reservation day has already ended.",
      });
      expect(harness.affirm).toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("does not create a provider attempt when the reserved day ends during final revalidation", async () => {
    const originalNow = Temporal.Now.instant;
    let now = Temporal.Instant.from("2099-06-10T21:59:59Z");
    Temporal.Now.instant = () => now;
    const reservation = buildSaleableCoworkReservation(
      "reserved-desk",
      "2099-06-10"
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-ca48-7390-8c94-2c1e454eee9a"
    );
    let revalidationCount = 0;
    const confirm = mock(() => {
      revalidationCount += 1;
      if (revalidationCount === 2) {
        // Midnight after the reserved date arrives during the final
        // revalidation inside the provider session start.
        now = Temporal.Instant.from("2099-06-10T22:00:00Z");
      }
      return Effect.succeed(makeReservation(orderId));
    });

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation,
        }),
        confirm,
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        message: "Reserved Desk reservation day has already ended.",
      });
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(harness.affirm).toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("does not complete an internal payment when the reserved day ends during final revalidation", async () => {
    const originalNow = Temporal.Now.instant;
    let now = Temporal.Instant.from("2099-06-10T21:59:59Z");
    Temporal.Now.instant = () => now;
    const zeroTotalReservationEndedDay = Schema.decodeUnknownSync(
      normalizedCoworkReservationOrderSchema
    )({
      kind: "cowork",
      entryTier: "open-space",
      date: "2099-06-10",
      coffee: false,
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420 777 777 777",
    });
    const acceptedQuote = buildCoworkReservationQuote(
      zeroTotalReservationEndedDay,
      {
        discountQuote: zeroTotalQuote,
      }
    );
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-e6ac-79d7-8ecd-e17dd99a57d6"
    );
    let revalidationCount = 0;
    const confirm = mock(() => {
      revalidationCount += 1;
      if (revalidationCount === 2) {
        // The Open Space day's midnight end arrives during the final
        // revalidation inside the internal payment completion.
        now = Temporal.Instant.from("2099-06-10T22:00:00Z");
      }
      return Effect.succeed(makeReservation(orderId));
    });

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildPayStateToken({
          orderId,
          reservation: zeroTotalReservationEndedDay,
          quote: acceptedQuote,
        }),
        acceptedQuote,
        affirm: mock(() =>
          Effect.succeed({
            quote: acceptedQuote,
            commitment: fullyDiscountedCommitment,
          })
        ),
        confirm,
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        message: "Open Space reservation day has already ended.",
      });
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(harness.affirm).toHaveBeenCalled();
      expect(harness.completeInternalPayment).not.toHaveBeenCalled();
      expect(harness.fulfillPaidOrder).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("recovers an active provider session after the meeting-room reservation ends", async () => {
    const endedReservation = buildEndedMeetingRoomReservation();
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-da0d-7c0b-8dc7-fcf158cdc7c9"
    );
    const quote = buildMeetingRoomQuote(undefined, endedReservation);
    const activeAttempt = {
      ...makeAttempt({
        id: "meeting-room-active-attempt",
        orderId,
        state: "pending",
        securityToken: "active-security-token",
        providerRedirectUrl: "https://payments.example/existing",
      }),
      amount: money(35_000),
    };
    const harness = await createCheckoutHarness({
      orderId,
      earlyPerformanceConsent: false,
      payStateToken: buildMeetingRoomPayStateToken({
        orderId,
        reservation: endedReservation,
        quote,
      }),
      activeAttempt,
      resumeNow: testInstant("2026-06-01T10:01:00Z"),
      reservationOverrides: {
        activePaymentAttemptId: activeAttempt.id,
        paymentState: "pending",
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "meeting-room" },
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: orderId,
      redirectUrl: "https://payments.example/existing",
      statusUrl: `/en-US/reservation/status/${orderId}`,
    });
    expect(harness.findAttempt).toHaveBeenCalledWith(activeAttempt.id);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("rechecks the meeting-room end immediately before starting payment", async () => {
    const originalNow = Temporal.Now.instant;
    let now = Temporal.Instant.from("2099-06-10T11:59:00Z");
    Temporal.Now.instant = () => now;
    const reservation = normalizedMeetingRoomReservationOrderSchema.make({
      kind: "meeting-room",
      duration: { unit: "hour", amount: 1 },
      reservationDate: "2099-06-10",
      startsAt: "2099-06-10T11:00:00Z",
      endsAt: "2099-06-10T12:00:00Z",
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420 777 777 777",
    });
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-10a4-73ba-8520-c07c4c1fc60b"
    );
    const quote = buildMeetingRoomQuote(undefined, reservation);
    const affirm = mock(() => {
      now = Temporal.Instant.from("2099-06-10T12:00:00.001Z");
      return Effect.succeed({
        quote,
        commitment: emptyCommitment,
      });
    });

    try {
      const harness = await createCheckoutHarness({
        orderId,
        payStateToken: buildMeetingRoomPayStateToken({
          orderId,
          reservation,
          quote,
        }),
        affirm,
        reservationOverrides: {
          productTier: null,
          productCoffee: false,
          productMonitorOption: null,
          reservationDetails: { kind: "meeting-room" },
        },
      });

      const error = await Effect.runPromise(Effect.flip(harness.effect));

      expect(error).toMatchObject({
        _tag: "CheckoutError",
        message: "Meeting-room reservation has already ended.",
      });
      expect(harness.affirm).toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    } finally {
      Temporal.Now.instant = originalNow;
    }
  });

  test("recovers an already-paid whole day after its start", async () => {
    const wholeDayReservation = buildStartedWholeDayReservation();
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-9cb3-7911-8a33-cb7fb85a0b7d"
    );
    const harness = await createCheckoutHarness({
      orderId,
      payStateToken: buildMeetingRoomPayStateToken({
        orderId,
        reservation: wholeDayReservation,
      }),
      reservationOverrides: {
        paymentState: "paid",
        paidAt: testInstant(),
        productTier: null,
        productCoffee: false,
        productMonitorOption: null,
        reservationDetails: { kind: "meeting-room" },
      },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-9cb3-7911-8a33-cb7fb85a0b7d"
      ),
      redirectUrl:
        "/en-US/reservation/status/0198c1a2-9cb3-7911-8a33-cb7fb85a0b7d?outcome=success",
      paid: true,
    });
    expect(harness.fulfillPaidOrder).toHaveBeenCalledWith(orderId);
    expect(harness.affirm).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("pays an in-flight checkout signed before staff labels without pricing_changed, recording the affirmed staff label", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-a553-7086-8cee-565f617a2093"
    );
    const acceptedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: discountedQuote,
    });
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: {
            ...discountedQuote,
            discounts: [
              {
                ...application,
                discount: {
                  ...application.discount,
                  staffLabel: "Letní sleva",
                },
              },
            ],
          },
        }),
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId,
      acceptedQuote,
      affirm,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(acceptedQuote.payment.discounts[0]?.discount).not.toHaveProperty(
      "staffLabel"
    );
    expect(result.status).toBe("redirect");
    expect(
      harness.createPendingProviderAttempt.mock.calls[0]?.[0].accountingSnapshot
        ?.quote.payment.discounts[0]?.discount
    ).toEqual({ ...application.discount, staffLabel: "Letní sleva" });
  });

  test("treats a translated-label edit as a quote change while retaining the accepted snapshot", async () => {
    const editedApplication = {
      ...application,
      discount: {
        ...application.discount,
        label: "Edited English summer label",
      },
    };
    const editedQuote: DiscountQuote = {
      ...discountedQuote,
      discounts: [editedApplication],
    };
    const acceptedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: discountedQuote,
    });
    const acceptedToken = buildPayStateToken({
      orderId: "0198c1a2-a04a-7521-8d79-84c4bca5f2a2",
      quote: acceptedQuote,
      checkoutSessionId: checkoutSessionIdSchema.make(
        "reservation-label-edited-session-id"
      ),
    });
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: editedQuote,
        }),
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-a04a-7521-8d79-84c4bca5f2a2",
      acceptedQuote,
      checkoutSessionId: checkoutSessionIdSchema.make(
        "reservation-label-edited-session-id"
      ),
      affirm,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(
      Effect.runSync(
        PayState.open(acceptedToken).pipe(Effect.provide(TestSealedStateKeys))
      ).quote.payment.discounts[0]?.discount.label
    ).toBe("Letni sleva 50 %");
    expect(result.status).toBe("pricing_changed");
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    expect(result.changedKeys).toEqual({
      sectionKeys: [],
      itemKeys: ["product:cowork:reserved-desk"],
    });
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.quote.payment.discounts[0]?.discount.label).toBe(
      "Edited English summer label"
    );
    expect(freshState.checkoutSessionId).toBe(
      checkoutSessionIdSchema.make("reservation-label-edited-session-id")
    );
  });

  test("keeps requested intent when final validation drops the applied pair", async () => {
    const requestedCode = canonicalCode("CAMPAIGN10");
    const submittedCode = canonicalCode("SUMMER50");
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: undiscountedQuote,
        }),
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-e914-7d79-8e66-c68517a6848e",
      acceptedQuote: buildCoworkReservationQuote(reservationData, {
        discountQuote: discountedQuote,
      }),
      submittedCode,
      requestedDiscountCode: requestedCode,
      affirm,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("pricing_changed");
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.requestedDiscountCode).toBe(requestedCode);
    expect(freshState.submittedCode).toBeUndefined();
    expect(freshState.submittedCodeDiscountId).toBeUndefined();
  });

  test("keeps requested intent on a changedKeys review rebuild without an applied pair", async () => {
    const requestedCode = canonicalCode("CAMPAIGN10");
    const changedKeys = {
      sectionKeys: ["order", "total"] as const,
      itemKeys: ["product:cowork:profi", "total:final"] as const,
    };
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-2cea-7934-8ace-7280ddb408cc",
      requestedDiscountCode: requestedCode,
      changedKeys,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("pricing_changed");
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.requestedDiscountCode).toBe(requestedCode);
    expect(freshState.submittedCode).toBeUndefined();
  });

  test("returns pricing_changed when an accepted discount disappears before payment", async () => {
    const submittedCode = canonicalCode("SUMMER50");
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: undiscountedQuote,
        }),
        commitment: emptyCommitment,
      })
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-b124-7214-84aa-afc0b54676b6",
      acceptedQuote: buildCoworkReservationQuote(reservationData, {
        discountQuote: discountedQuote,
      }),
      submittedCode,
      affirm,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result.status).toBe("pricing_changed");
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    expectFreshPayStateFromOneSeal(result);
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    expect(
      Effect.runSync(
        PayState.open(freshToken ?? "").pipe(
          Effect.provide(TestSealedStateKeys)
        )
      ).submittedCode
    ).toBeUndefined();
    expect(affirm).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: expect.objectContaining({
          payment: expect.objectContaining({
            discounts: [application],
          }),
        }),
      })
    );
    expect(harness.updateReservationDetails).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("fails without pricing_changed when accepted discounts cannot be affirmed", async () => {
    const unavailable = new DiscountAffirmationUnavailableError({
      message: "Calendar was unavailable.",
      discountIds: [application.discount.id],
    });
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-f562-71d8-848e-7c930e50dee3",
      acceptedQuote: buildCoworkReservationQuote(reservationData, {
        discountQuote: discountedQuote,
      }),
      affirm: mock(() => Effect.fail(unavailable)),
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "checkout_failed",
      cause: unavailable,
    });
    expect(harness.updateReservationDetails).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("refreshes the Dotypos note with public discount labels before provider creation", async () => {
    const events: string[] = [];
    const acceptedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: discountedQuote,
    });
    const affirm = mock(() =>
      Effect.succeed({
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: discountedQuote,
        }),
        commitment: privateCommitment,
      })
    );
    const createHostedPaymentPage = mock(() => {
      events.push("provider-created");
      return Effect.succeed({
        securityToken: "provider-security-token",
        hostedPage: "https://payments.example/hosted",
      });
    });
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-2cfd-770a-8616-e6275dd179d4",
      acceptedQuote,
      affirm,
      createHostedPaymentPage,
    });
    harness.updateReservation.mockImplementation((input) => {
      events.push("note-updated");
      return Effect.succeed(input).pipe(Effect.asVoid);
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toEqual({
      status: "redirect",
      orderId: workspaceReservationIdSchema.make(
        "0198c1a2-2cfd-770a-8616-e6275dd179d4"
      ),
      redirectUrl: "https://payments.example/hosted",
      statusUrl:
        "/en-US/reservation/status/0198c1a2-2cfd-770a-8616-e6275dd179d4",
    });
    expect(events).toEqual(["note-updated", "provider-created"]);
    expect(harness.updateReservation).toHaveBeenCalledTimes(1);
    const note = harness.updateReservation.mock.calls[0]?.[0]?.note;
    expect(note).toContain("Sleva: Letni sleva 50 % (");
    expect(note).toContain("-205\u00a0Kč");
    expect(note).not.toContain("public-summer-sale");
    expect(note).not.toContain("private-provider-namespace");
    expect(note).not.toContain("private-provider-reference");
  });

  test("does not create a payment attempt when the Dotypos note refresh fails", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-cb54-7e02-8fd4-03b393f3ef8a",
    });
    harness.updateReservation.mockImplementation(() =>
      Effect.fail(
        new DotyposUnavailable({
          operation: "updateReservation",
          request: "reservation.patch",
          reason: "transport",
        })
      )
    );

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      message:
        "Payment checkout could not be started. Please review your details and try again.",
    });
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  // Only the real client builds the error Nexi's answer turns into, and only
  // the real logger reads all of it.
  test.each([
    ["an empty body", ""],
    ["an HTML page", "<html><body>Jana Synthetic</body></html>"],
  ])(
    "answers the customer and logs one line when Nexi fails with %s",
    async (_case, body) => {
      const nexiServer = Bun.serve({
        port: 0,
        fetch: () => new Response(body, { status: 503 }),
      });
      const lines: string[] = [];
      const error = spyOn(console, "error").mockImplementation((line) => {
        lines.push(String(line));
      });
      try {
        const harness = await createCheckoutHarness({
          orderId: "0198c1a2-c6e4-72b6-8ecd-d55689fe8e54",
          createHostedPaymentPage: mock<CreateHostedPage>((input) =>
            NexiService.use((nexi) => nexi.createHostedPaymentPage(input)).pipe(
              Effect.provide(
                NexiService.Live.pipe(
                  Layer.provide(
                    Layer.succeed(NexiRuntimeConfig, {
                      baseUrl: nexiServer.url.origin,
                      apiKey: "synthetic-key",
                      apiTimeout: 1000,
                    })
                  )
                )
              )
            )
          ),
        });

        expect(
          await Effect.runPromise(
            Effect.flip(harness.effect).pipe(
              Effect.provide(WorkspaceLoggerLive)
            )
          )
        ).toMatchObject({ _tag: "CheckoutError", code: "checkout_failed" });
      } finally {
        error.mockRestore();
        await nexiServer.stop(true);
      }

      const failures = lines.filter((line) =>
        line.includes("Nexi hosted payment page request failed")
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('\\"statusCode\\":503');
      expect(lines.join("\n")).not.toMatch(/Jana|<html>|synthetic-key/);
    }
  );

  test("marks HPP provider-create failures atomically for the reservation", async () => {
    const createHostedPaymentPage = mock(() =>
      Effect.fail(
        new ExternalAPIError({
          service: "Nexi",
          operation: "createHostedPaymentPage",
          statusCode: 400,
          message: "provider create failed",
        })
      )
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-c6e4-72b6-8ecd-d55689fe8e54",
      createHostedPaymentPage,
    });

    await Effect.runPromise(Effect.flip(harness.effect));

    expect(harness.markTerminalForReservation).toHaveBeenCalledTimes(1);
    expect(harness.markTerminalForReservation).toHaveBeenCalledWith({
      id: "attempt-0198c1a2-c6e4-72b6-8ecd-d55689fe8e54",
      orderId: "0198c1a2-c6e4-72b6-8ecd-d55689fe8e54",
      state: "failed",
      failureCode: "nexi_hpp_create_failed",
      providerStatus: "hpp_create_http_400",
      // Never an attempt that has its page by now.
      fromAttemptStates: ["created"],
    });
    expect(harness.updateReservation).toHaveBeenCalledTimes(1);
  });

  test.each([
    [false, "request_not_sent"],
    [true, "fallback_eligible"],
  ] as const)(
    "marks a Nexi connection refusal with fallback eligibility %s",
    async (connectionFallback, unpaidOutcome) => {
      const orderId = "0198c1a2-c6e4-72b6-8ecd-d55689fe8e54";
      const harness = await createCheckoutHarness({
        orderId,
        connectionFallback,
        createHostedPaymentPage: mock(() =>
          Effect.fail(
            new NetworkError({
              message: "connection refused",
              requestNotSent: true,
            })
          )
        ),
      });

      await Effect.runPromise(Effect.flip(harness.effect));

      expect(harness.markTerminalForReservation).toHaveBeenCalledWith({
        id: `attempt-${orderId}`,
        orderId,
        state: "failed",
        ...unpaidOutcomeColumns(unpaidOutcome),
        fromAttemptStates: ["created"],
        requireTransition: true,
        providerStatus: "hpp_request_not_sent",
      });
    }
  );

  test.each([
    [
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        statusCode: 503,
        message: `${testEmailAddress("guest")}: provider outcome unknown`,
      }),
      "hpp_create_http_503",
    ],
    [
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        statusCode: 421,
        errorCode: "GW0001",
      }),
      "hpp_create_http_421_GW0001",
    ],
    // Codes outside Nexi's documented ones, as the Nexi client names them.
    ...(["XY0001", "unrecognized"] as const).map(
      (unrecognizedErrorCode) =>
        [
          new ExternalAPIError({
            service: "Nexi",
            operation: "createHostedPaymentPage",
            statusCode: 503,
            unrecognizedErrorCode,
          }),
          `hpp_create_http_503_${unrecognizedErrorCode}`,
        ] as const
    ),
    [
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        statusCode: 500,
        reason: "invalid.merchant-url",
      }),
      "hpp_create_http_500_invalid.merchant-url",
    ],
    [
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        statusCode: 500,
        errorCode: "GW0001",
        reason: "invalid.amount",
      }),
      "hpp_create_http_500_GW0001_invalid.amount",
    ],
    [
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        message: "Nexi returned an invalid response.",
      }),
      "hpp_create_invalid_response",
    ],
    [
      new NetworkError({ message: "provider timed out", timedOut: true }),
      "hpp_create_timeout",
    ],
    [
      new NetworkError({ message: "socket hang up" }),
      "hpp_create_network_error",
    ],
  ])(
    "retains an ambiguous HPP creation attempt with why it failed (%s)",
    async (failure, providerStatus) => {
      const createHostedPaymentPage = mock(() => Effect.fail(failure));
      const orderId = "0198c1a2-5a25-71ee-87c6-32d4704ae49f";
      const harness = await createCheckoutHarness({
        orderId,
        createHostedPaymentPage,
        connectionFallback: true,
      });

      await Effect.runPromise(Effect.flip(harness.effect));

      expect(harness.recordSessionFailure.mock.calls).toEqual([
        [
          {
            id: paymentAttemptIdSchema.make(`attempt-${orderId}`),
            providerStatus,
          },
        ],
      ]);
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
      expect(harness.updateReservation).toHaveBeenCalledTimes(1);
    }
  );

  test("answers the session failure itself when recording it fails", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-5a25-71ee-87c6-32d4704ae49f",
      createHostedPaymentPage: mock(() =>
        Effect.fail(new NetworkError({ message: "socket hang up" }))
      ),
    });
    const failure = await Effect.runPromise(Effect.flip(harness.effect));
    harness.recordSessionFailure.mockImplementation(() =>
      Effect.fail(
        new PaymentLifecycleStateError({
          operation: "recordSessionFailure",
          paymentReference: { type: "paymentAttemptId", id: "synthetic" },
          message: "The attempt moved on.",
        })
      )
    );

    expect(await Effect.runPromise(Effect.flip(harness.effect))).toEqual(
      failure
    );
  });

  describe("a hosted page Nexi did not create", () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-5a25-71ee-87c6-32d4704ae49f"
    );
    const nexiFailure = (statusCode: number) =>
      new ExternalAPIError({
        service: "Nexi",
        operation: "createHostedPaymentPage",
        statusCode,
      });
    const orderAbsent = () => Effect.fail(nexiFailure(404));
    const orderExists: NexiService["Service"]["getOrder"] = ({ orderId }) =>
      Effect.succeed({ orderId, operations: [] });
    const orderUnknown = () =>
      Effect.fail(new NetworkError({ message: "Nexi does not answer" }));
    const createsPageAfter = (
      ...failures: readonly (ExternalAPIError | NetworkError)[]
    ) => {
      const remaining = [...failures];
      return mock<CreateHostedPage>(() => {
        const failure = remaining.shift();
        return failure
          ? Effect.fail(failure)
          : Effect.succeed({
              securityToken: "provider-security-token",
              hostedPage: "https://payments.example/hosted",
            });
      });
    };
    const sentOrderIds = (harness: {
      readonly createHostedPaymentPage: Mock<CreateHostedPage>;
    }) =>
      harness.createHostedPaymentPage.mock.calls.map(([input]) =>
        String(input.orderId)
      );

    test("is created again at once for the same order when Nexi says it holds none", async () => {
      const harness = await createCheckoutHarness({
        orderId,
        createHostedPaymentPage: createsPageAfter(nexiFailure(503)),
        findOrder: mock(orderAbsent),
      });

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        redirectUrl: "https://payments.example/hosted",
      });
      const sent = sentOrderIds(harness);
      expect(sent).toHaveLength(2);
      expect(new Set(sent).size).toBe(1);
      expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
    });

    test.each([
      ["holds the order", nexiFailure(503), mock(orderExists)],
      ["can't be asked", nexiFailure(503), mock(orderUnknown)],
      [
        "never answered the creation",
        new NetworkError({ message: "timed out", timedOut: true }),
        mock(orderAbsent),
      ],
    ] as const)(
      "is not created again at once when Nexi %s",
      async (_case, failure, findOrder) => {
        const harness = await createCheckoutHarness({
          orderId,
          createHostedPaymentPage: createsPageAfter(failure),
          findOrder,
        });

        await Effect.runPromise(Effect.flip(harness.effect));

        expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(1);
        expect(harness.recordSessionFailure).toHaveBeenCalledTimes(1);
        expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
      }
    );

    test("stops asking for an answer that takes too long", async () => {
      const harness = await createCheckoutHarness({
        orderId,
        createHostedPaymentPage: createsPageAfter(nexiFailure(503)),
        findOrder: mock(() => Effect.never),
      });

      await Effect.runPromise(withInstantSleeps(Effect.flip(harness.effect)));

      expect(harness.recordSessionFailure).toHaveBeenCalledTimes(1);
      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(1);
    });

    test("is tried only once more", async () => {
      const harness = await createCheckoutHarness({
        orderId,
        createHostedPaymentPage: createsPageAfter(
          nexiFailure(503),
          nexiFailure(502)
        ),
        findOrder: mock(orderAbsent),
      });

      await Effect.runPromise(Effect.flip(harness.effect));

      expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(2);
      expect(harness.recordSessionFailure.mock.calls).toEqual([
        [expect.objectContaining({ providerStatus: "hpp_create_http_502" })],
      ]);
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
    });

    // A repeated order id can be refused because the first request went
    // through after all, so only Nexi's own word ends the attempt.
    test.each([
      ["ends", "holds none", orderAbsent, true],
      ["keeps", "holds it", orderExists, false],
      ["keeps", "can't be asked", orderUnknown, false],
    ] as const)(
      "%s the attempt when the second try is refused and Nexi %s",
      async (_verb, _case, answer, ended) => {
        const answers = [orderAbsent, answer];
        const harness = await createCheckoutHarness({
          orderId,
          createHostedPaymentPage: createsPageAfter(
            nexiFailure(503),
            nexiFailure(400)
          ),
          findOrder: mock<NexiService["Service"]["getOrder"]>((input) =>
            (answers.shift() ?? orderUnknown)(input)
          ),
        });

        await Effect.runPromise(Effect.flip(harness.effect));

        expect(harness.markTerminalForReservation).toHaveBeenCalledTimes(
          ended ? 1 : 0
        );
        expect(harness.recordSessionFailure).toHaveBeenCalledTimes(
          ended ? 0 : 1
        );
      }
    );

    const createPayingAgain = (
      options: Partial<CheckoutHarnessOptions> & {
        readonly failure?: string | null;
      }
    ) => {
      const { failure = "hpp_create_http_503", ...rest } = options;
      const activeAttempt = {
        ...makeAttempt({ id: "unopened-attempt", orderId }),
        lastProviderStatus: failure,
      };
      return createCheckoutHarness({
        orderId,
        activeAttempt,
        resumeNow: testInstant("2026-06-01T10:02:00Z"),
        reservationOverrides: {
          paymentState: "pending",
          activePaymentAttemptId: activeAttempt.id,
        },
        findOrder: mock(orderAbsent),
        ...rest,
      });
    };

    test("opens when the customer pays again, for the same attempt and order", async () => {
      const harness = await createPayingAgain({
        accountAuthority: { session: {}, lockProbe: { held: false } },
        returnTarget: "app",
      });

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        redirectUrl: "https://payments.example/hosted",
      });
      expect(sentOrderIds(harness)).toEqual(["unopened-attempt"]);
      expect(harness.attachHostedPaymentPage).toHaveBeenCalledWith(
        expect.objectContaining({ id: "unopened-attempt" })
      );
      expect(harness.rereadUnderAccountLock).toContain(true);
      expect(harness.recordPaymentReturnTarget).toHaveBeenCalledWith(
        expect.objectContaining({ paymentReturnTarget: "app" })
      );
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.affirm).not.toHaveBeenCalled();
      expect(
        harness.analyticsEvents.filter(({ event }) => event.includes("payment"))
      ).toHaveLength(1);
    });

    test("opens after a prepared retry's own page failed", async () => {
      const activeAttempt = {
        ...makeAttempt({ id: "unopened-attempt", orderId }),
        lastProviderStatus: "hpp_create_timeout",
      };
      const harness = await createPayingAgain({
        useRealPayableCheckout: true,
        activeAttempt,
        payStateToken: buildPayStateToken({
          orderId,
          retriedAttemptId: "earlier-attempt",
        }),
      });
      harness.findNewestAttempt.mockImplementation(() =>
        Effect.succeed(activeAttempt)
      );

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        redirectUrl: "https://payments.example/hosted",
      });
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    });

    test("fails without ending the attempt while Nexi is still unwell", async () => {
      const harness = await createPayingAgain({
        findOrder: mock(orderUnknown),
      });

      expect(
        await Effect.runPromise(Effect.flip(harness.effect))
      ).toMatchObject({
        code: "checkout_failed",
        cause: { _tag: "PaymentProviderError" },
      });
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
      expect(harness.markTerminalForReservation).not.toHaveBeenCalled();
    });

    test.each<[string, Parameters<typeof createPayingAgain>[0]]>([
      ["Nexi holds the order", { findOrder: mock(orderExists) }],
      ["its request is still under way", { failure: null }],
      [
        "the price changed since",
        {
          acceptedQuote: buildCoworkReservationQuote(reservationData, {
            discountQuote: discountedQuote,
          }),
        },
      ],
      [
        "the attempt was abandoned",
        { resumeNow: testInstant("2026-06-01T10:30:00Z") },
      ],
    ])("keeps the customer waiting when %s", async (_case, options) => {
      const harness = await createPayingAgain(options);

      expect(await Effect.runPromise(harness.effect)).toEqual({
        status: "in_progress",
      });
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
      expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    });

    test.each(["signed checkout", "status"] as const)(
      "opens once in a shared window when the customer presses twice from the %s page",
      async (entry) => {
        const unopened = {
          ...makeAttempt({ id: "unopened-attempt", orderId }),
          lastProviderStatus: "hpp_create_http_503",
        };
        let card: PaymentAttempt = unopened;
        const lockProbe = { held: false };
        const createdUnderLock: boolean[] = [];
        const harness = await createPayingAgain({
          activeAttempt: unopened,
          findWindowCard: () => card,
          accountAuthority: { session: {}, lockProbe, exclusiveLock: true },
          publicPaymentExpiresAt: testInstant("2026-06-01T10:30:00Z"),
          ...(entry === "status"
            ? { resumePayment: "card" }
            : {
                sharedWindow: "visible",
                startPayment: {
                  method: "card",
                  fio: { accountKey: "receiving-account" },
                },
              }),
          createHostedPaymentPage: mock<CreateHostedPage>(() =>
            Effect.promise(async () => {
              createdUnderLock.push(lockProbe.held);
              // Long enough for the other press to reach the provider.
              await Bun.sleep(20);
              return {
                securityToken: "provider-security-token",
                hostedPage: "https://payments.example/hosted",
              };
            })
          ),
        });
        harness.attachHostedPaymentPage.mockImplementation(() =>
          Effect.sync(() => {
            const attached = {
              ...unopened,
              provider: "nexi" as const,
              state: "pending" as const,
              providerOrderCreatedAt: testInstant(),
              securityToken: "provider-security-token",
              providerRedirectUrl: "https://payments.example/hosted",
            };
            card = attached;
            return attached;
          })
        );

        const page = {
          status: "redirect",
          redirectUrl: "https://payments.example/hosted",
        };
        expect(
          await Promise.all([
            Effect.runPromise(harness.effect),
            Effect.runPromise(harness.effect),
          ])
        ).toMatchObject([page, page]);
        expect(createdUnderLock).toEqual([true]);
        expect(sentOrderIds(harness)).toEqual(["unopened-attempt"]);
        expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
      }
    );

    test("opens with a saved card chosen for the second try", async () => {
      const harness = await createPayingAgain({
        savedCardId: "dhcheckout1234",
        accountAuthority: { session: {} },
        reservationOverrides: {
          paymentState: "pending",
          activePaymentAttemptId:
            paymentAttemptIdSchema.make("unopened-attempt"),
          authorAccountId: sectionAccountId,
        },
        findContract: (key) =>
          Effect.succeed({
            ...key,
            id: "card-row",
            state: "active",
            providerCustomerId: getSavedCardCustomerReference(sectionAccountId),
            displayCircuit: "VISA",
            displaySuffix: "1234",
            createdAt: testInstant(),
            updatedAt: testInstant(),
          }),
      });

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
      });
      expect(harness.attachHostedPaymentPage).toHaveBeenCalledWith(
        expect.objectContaining({ providerRedirectUrl: null })
      );
    });
  });

  test("returns refreshed pricing when code claim admission loses a race", async () => {
    const requestedCode = canonicalCode("CAMPAIGN10");
    const acceptedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: discountedQuote,
    });
    const affirm = mock<Affirm>(() => Effect.die("Unexpected pricing call."))
      .mockImplementationOnce(() =>
        Effect.succeed({
          quote: acceptedQuote,
          commitment: privateCommitment,
        })
      )
      .mockImplementationOnce(() =>
        Effect.succeed({
          quote: buildCoworkReservationQuote(reservationData),
          commitment: emptyCommitment,
        })
      );
    const createPendingProviderAttempt = mock(() =>
      Effect.fail(
        new DiscountClaimError({
          operation: "reserve",
          reason: "usage_limit_reached",
          message: "The last use was claimed concurrently.",
        })
      )
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-f7a9-7105-842b-7b86f3b3b295",
      acceptedQuote,
      requestedDiscountCode: requestedCode,
      accountAuthority: { session: {}, activityState: "active" },
      affirm,
      createPendingProviderAttempt,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "pricing_changed",
      freshSummary: {
        total: money(53_000),
      },
    });
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    expectFreshPayStateFromOneSeal(result);
    expect(affirm).toHaveBeenCalledTimes(2);
    expect(createPendingProviderAttempt).toHaveBeenCalledTimes(1);
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    expect(harness.accountEvents).toEqual([
      "account-session",
      "account-lock-acquired",
      "account-activity",
      "account-lock-released",
    ]);
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.requestedDiscountCode).toBe(requestedCode);
  });

  test("returns refreshed pricing when a zero-total code loses claim admission", async () => {
    const requestedCode = canonicalCode("CAMPAIGN10");
    const acceptedQuote = buildCoworkReservationQuote(zeroTotalReservation, {
      discountQuote: zeroTotalQuote,
    });
    const affirm = mock<Affirm>(() => Effect.die("Unexpected pricing call."))
      .mockImplementationOnce(() =>
        Effect.succeed({
          quote: acceptedQuote,
          commitment: fullyDiscountedCommitment,
        })
      )
      .mockImplementationOnce(() =>
        Effect.succeed({
          quote: buildCoworkReservationQuote(reservationData),
          commitment: emptyCommitment,
        })
      );
    const completeInternalPayment = mock(() =>
      Effect.fail(
        new DiscountClaimError({
          operation: "reserve",
          reason: "usage_limit_reached",
          message: "The last use was claimed concurrently.",
        })
      )
    );
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-6f7a-7246-87d3-bc8f921f2a2e",
      acceptedQuote,
      requestedDiscountCode: requestedCode,
      affirm,
      completeInternalPayment,
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "pricing_changed",
      freshSummary: {
        total: money(53_000),
      },
    });
    expect(affirm).toHaveBeenCalledTimes(2);
    expect(completeInternalPayment).toHaveBeenCalledTimes(1);
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    if (result.status !== "pricing_changed") {
      throw new Error("Expected pricing_changed result");
    }
    const freshToken = new URL(
      result.freshPayUrl,
      "https://deskohub.test"
    ).searchParams.get(payStateTokenQueryParam);
    const freshState = Effect.runSync(
      PayState.open(freshToken ?? "").pipe(Effect.provide(TestSealedStateKeys))
    );
    expect(freshState.requestedDiscountCode).toBe(requestedCode);
  });

  describe("payment with a saved card", () => {
    const orderId = "0198c1a2-99b1-754d-8a98-8177431f4513";
    const savedCardId = "dhcheckout1234";
    const reservationOverrides = { authorAccountId: sectionAccountId };
    const reference = getSavedCardCustomerReference(sectionAccountId);
    const contract =
      (
        state: "active" | "removed"
      ): SavedCardContractRepository["Service"]["findContract"] =>
      ({ customerAccountId, providerContractId }) =>
        Effect.succeed({
          id: "card-row",
          customerAccountId,
          providerContractId,
          providerCustomerId: reference,
          displayCircuit: "VISA",
          displaySuffix: "1234",
          state,
          createdAt: testInstant(),
          updatedAt: testInstant(),
        });
    const zeroTotal = buildCoworkReservationQuote(zeroTotalReservation, {
      discountQuote: zeroTotalQuote,
    });
    const openPayment = makeAttempt({
      id: "open-payment",
      orderId: workspaceReservationIdSchema.make(orderId),
      state: "pending",
      securityToken: "open-payment-token",
      providerRedirectUrl: "https://payments.example/open-payment",
    });
    const payingOverrides = {
      ...reservationOverrides,
      paymentState: "pending",
      activePaymentAttemptId: openPayment.id,
    } as const;

    const createPayingAgain = async (
      options: Partial<CheckoutHarnessOptions> = {}
    ) => {
      const endedPayment = makeAttempt({
        id: "ended-payment",
        orderId: workspaceReservationIdSchema.make(orderId),
        state: "failed",
      });
      const harness = await createCheckoutHarness({
        orderId,
        savedCardId,
        useRealPayableCheckout: true,
        payStateToken: buildPayStateToken({
          orderId,
          retriedAttemptId: endedPayment.id,
        }),
        reservationOverrides: {
          ...reservationOverrides,
          paymentState: "failed",
        },
        accountAuthority: { session: {} },
        findContract: contract("active"),
        ...options,
      });
      harness.findNewestAttempt.mockImplementation(() =>
        Effect.succeed(endedPayment)
      );
      return harness;
    };

    test("pays again with a saved card after the earlier payment ended", async () => {
      const harness = await createPayingAgain();

      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        redirectUrl: "https://payments.example/hosted",
      });
      expect(harness.attachHostedPaymentPage).toHaveBeenCalledWith(
        expect.objectContaining({ providerRedirectUrl: null })
      );
    });

    test("refuses to pay again with a saved card when another press opened a payment page meanwhile", async () => {
      const lockProbe = { held: false };
      const harness = await createPayingAgain({
        activeAttempt: openPayment,
        accountAuthority: { session: {}, lockProbe },
      });
      // Only the read under the account lock sees the other press's payment.
      harness.findReservation.mockImplementation(() =>
        Effect.sync(() =>
          lockProbe.held
            ? { ...harness.reservationRecord, ...payingOverrides }
            : harness.reservationRecord
        )
      );

      expect(
        await Effect.runPromise(Effect.flip(harness.effect))
      ).toMatchObject({ code: "checkout_failed" });
      expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
      expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
    });

    test("binds the author's active card under lock and keeps its page out of shared links", async () => {
      const lockProbe = { held: false };
      const findContract = mock<
        SavedCardContractRepository["Service"]["findContract"]
      >((key) => {
        expect(lockProbe.held).toBe(true);
        return contract("active")(key);
      });
      const harness = await createCheckoutHarness({
        orderId,
        savedCardId,
        reservationOverrides,
        accountAuthority: { session: {}, lockProbe },
        findContract,
        startPayment: {
          method: "card",
          fio: { accountKey: "receiving-account" },
        },
      });
      expect(await Effect.runPromise(harness.effect)).toMatchObject({
        status: "redirect",
        redirectUrl: "https://payments.example/hosted",
      });
      expect(findContract).toHaveBeenCalledWith({
        customerAccountId: sectionAccountId,
        providerContractId: savedCardId,
      });
      expect(harness.createHostedPaymentPage).toHaveBeenCalledWith(
        expect.objectContaining({
          contract: {
            action: "SUBSEQUENT_PAYMENT",
            contractId: savedCardId,
            contractType: "CIT",
            customerReference: reference,
          },
        })
      );
      expect(harness.attachHostedPaymentPage).toHaveBeenCalledWith(
        expect.objectContaining({ providerRedirectUrl: null })
      );
    });

    test.each([
      ["signed out", { accountAuthority: { session: null } }],
      [
        "another author's link",
        {
          reservationOverrides: {
            authorAccountId: customerAccountIdSchema.make("another-author"),
          },
        },
      ],
      [
        "deleted account",
        {
          accountAuthority: {
            session: {},
            activityState: "deletion-requested",
          },
        },
      ],
      ["unknown card", { findContract: () => Effect.succeed(null) }],
      ["removed card", { findContract: contract("removed") }],
      ["QR transfer", { startPayment: { method: "qr" } }],
      [
        "an order whose payment page is open",
        {
          reservationOverrides: payingOverrides,
          activeAttempt: openPayment,
          findContract: contract("active"),
        },
      ],
      [
        "an order another press opened a payment page for meanwhile",
        {
          lockedReservationOverrides: payingOverrides,
          activeAttempt: openPayment,
          findContract: contract("active"),
        },
      ],
      [
        "an order with nothing left to pay",
        {
          acceptedQuote: zeroTotal,
          affirm: mock(() =>
            Effect.succeed({
              quote: zeroTotal,
              commitment: fullyDiscountedCommitment,
            })
          ),
          findContract: contract("active"),
        },
      ],
      [
        "an agent's booking",
        {
          reservationOverrides: {
            ...reservationOverrides,
            agentClientId: customerAgentClientIdSchema.make(
              "https://agent.example/client"
            ),
          },
        },
      ],
    ] as const)(
      "refuses %s before recording evidence or starting payment",
      async (_reason, overrides) => {
        const harness = await createCheckoutHarness({
          orderId,
          savedCardId,
          reservationOverrides,
          accountAuthority: { session: {} },
          ...overrides,
        });
        expect(
          await Effect.runPromise(Effect.flip(harness.effect))
        ).toMatchObject({ code: "checkout_failed" });
        expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
        expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
        expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
      }
    );
  });

  test("starts its author's checkout after the session ended without consulting account activity", async () => {
    const author = customerAccountIdSchema.make(crypto.randomUUID());
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-99b1-754d-8a98-8177431f4513",
      reservationOverrides: { authorAccountId: author },
      accountAuthority: { session: null },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({ status: "redirect" });
    expect(harness.updateReservationDetails).toHaveBeenCalledTimes(1);
    expect(harness.updateReservation).toHaveBeenCalledTimes(1);
    expect(harness.reservationRecord.authorAccountId).toBe(author);
    expect(harness.accountEvents).toEqual([]);
  });

  test("does not make a payer the author of a reservation another account created", async () => {
    const author = customerAccountIdSchema.make(crypto.randomUUID());
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-c6c5-7df4-8df7-1958f48a450c",
      reservationOverrides: { authorAccountId: author },
      accountAuthority: { session: {}, activityState: "active" },
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({
      status: "redirect",
      redirectUrl: "https://payments.example/hosted",
    });
    expect(harness.createPendingProviderAttempt).toHaveBeenCalledTimes(1);
    expect(harness.createHostedPaymentPage).toHaveBeenCalledTimes(1);
    expect(harness.reservationRecord.authorAccountId).toBe(author);
  });

  test("holds the account advisory lock across hosted checkout state creation", async () => {
    const lockProbe = { held: false };
    const lockSamples: boolean[] = [];
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-fc71-79d9-82b5-90ca12ae3aee",
      accountAuthority: { session: {}, activityState: "active", lockProbe },
      createHostedPaymentPage: mock(() => {
        lockSamples.push(lockProbe.held);
        return Effect.succeed({
          securityToken: "provider-security-token",
          hostedPage: "https://payments.example/hosted",
        });
      }),
    });

    const result = await Effect.runPromise(harness.effect);

    expect(result).toMatchObject({ status: "redirect" });
    expect(lockSamples).toEqual([true]);
  });

  test("stops a deletion-marked account before updating the reservation or starting payment", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-35ef-773b-86ec-8b35c8f9e29d",
      accountAuthority: {
        session: { deletionRequested: true },
        activityState: "deletion-requested",
      },
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "checkout_failed",
    });
    expect(harness.accountEvents).toEqual([
      "account-session",
      "account-lock-acquired",
      "account-activity",
      "account-lock-released",
    ]);
    expect(harness.updateReservationDetails).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
    expect(harness.completeInternalPayment).not.toHaveBeenCalled();
    expect(harness.createHostedPaymentPage).not.toHaveBeenCalled();
  });

  test("stops checkout when the account row disappears during the authority window", async () => {
    const harness = await createCheckoutHarness({
      orderId: "0198c1a2-37a9-7cb2-8b36-fd9751072ec0",
      accountAuthority: { session: {}, activityState: "missing" },
    });

    const error = await Effect.runPromise(Effect.flip(harness.effect));

    expect(error).toMatchObject({
      _tag: "CheckoutError",
      code: "checkout_failed",
    });
    expect(harness.accountEvents).toEqual([
      "account-session",
      "account-lock-acquired",
      "account-activity",
      "account-lock-released",
    ]);
    expect(harness.updateReservationDetails).not.toHaveBeenCalled();
    expect(harness.updateReservation).not.toHaveBeenCalled();
    expect(harness.recordLegalEvidence).not.toHaveBeenCalled();
    expect(harness.createPendingProviderAttempt).not.toHaveBeenCalled();
  });

  describe("hold deadline on a price review", () => {
    const signedFiveMinutesAgo = () =>
      Temporal.Now.instant().subtract({ minutes: 5 });

    const reviewedPayState = async (
      harness: Awaited<ReturnType<typeof createCheckoutHarness>>
    ) => {
      const result = await Effect.runPromise(harness.effect);
      if (result.status !== "pricing_changed") {
        throw new Error("Expected pricing_changed result");
      }
      return Effect.runSync(
        PayState.open(result.freshPayStateToken).pipe(
          Effect.provide(TestSealedStateKeys)
        )
      );
    };

    const signedExp = (payStateToken: string) =>
      Effect.runSync(
        PayState.open(payStateToken).pipe(Effect.provide(TestSealedStateKeys))
      ).exp;

    test("keeps the signed deadline while a pending review moves the token's expiry", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-2bbe-7a5a-8331-107b6fb88a7d"
      );
      const payStateToken = buildPayStateToken({
        orderId,
        changedKeys: { sectionKeys: ["total"], itemKeys: ["total:final"] },
        issuedAt: signedFiveMinutesAgo(),
      });

      const fresh = await reviewedPayState(
        await createCheckoutHarness({ orderId, payStateToken })
      );

      expect(fresh.holdExpiresAt).toBe(payStateHoldExpiresAt);
      expect(fresh.exp).toBeGreaterThan(signedExp(payStateToken));
    });

    test("keeps the signed deadline while a repricing moves the token's expiry", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "0198c1a2-d876-751b-8c96-e5bec3187e92"
      );
      const payStateToken = buildPayStateToken({
        orderId,
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: discountedQuote,
        }),
        submittedCode: canonicalCode("SUMMER50"),
        issuedAt: signedFiveMinutesAgo(),
      });
      const affirm = mock(() =>
        Effect.succeed({
          quote: buildCoworkReservationQuote(reservationData, {
            discountQuote: undiscountedQuote,
          }),
          commitment: emptyCommitment,
        })
      );

      const fresh = await reviewedPayState(
        await createCheckoutHarness({ orderId, payStateToken, affirm })
      );

      expect(affirm).toHaveBeenCalled();
      expect(fresh.holdExpiresAt).toBe(payStateHoldExpiresAt);
      expect(fresh.exp).toBeGreaterThan(signedExp(payStateToken));
    });

    test.each([
      { name: "a pending review", changedKeys: true },
      { name: "a repricing", changedKeys: false },
    ] as const)(
      "gives $name of a token signed without the deadline the stored one",
      async ({ changedKeys }) => {
        const orderId = crypto.randomUUID();
        const affirm = mock(() =>
          Effect.succeed({
            quote: buildCoworkReservationQuote(reservationData, {
              discountQuote: undiscountedQuote,
            }),
            commitment: emptyCommitment,
          })
        );
        const payStateToken = changedKeys
          ? buildPayStateToken({
              orderId,
              changedKeys: {
                sectionKeys: ["total"],
                itemKeys: ["total:final"],
              },
              withoutHoldExpiry: true,
            })
          : buildPayStateToken({
              orderId,
              quote: buildCoworkReservationQuote(reservationData, {
                discountQuote: discountedQuote,
              }),
              submittedCode: canonicalCode("SUMMER50"),
              withoutHoldExpiry: true,
            });

        const fresh = await reviewedPayState(
          await createCheckoutHarness({ orderId, payStateToken, affirm })
        );

        expect(fresh.holdExpiresAt).toBe(storedHoldExpiresAt);
      }
    );
  });
});

describe("a Pay state whose entered code was removed", () => {
  test("asks for the new price to be reviewed, then pays it once accepted", async () => {
    const orderId = workspaceReservationIdSchema.make(
      "0198c1a2-c92d-72eb-8070-9af0578034a6"
    );
    const [
      { clearDiscountCodeFromPayState },
      { acceptPayStatePriceChange },
      { PayableCheckoutMock },
      { WorkspaceReservationRepository },
    ] = await Promise.all([
      import("./pay-state-discount-code"),
      import(
        "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-price-acceptance"
      ),
      import("./payable-checkout.service.mock"),
      import(
        "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
      ),
    ]);
    const clearedQuote = buildCoworkReservationQuote(reservationData, {
      discountQuote: undiscountedQuote,
    });
    const tokenStore = Layer.mergeAll(
      Layer.mock(WorkspaceReservationRepository, {}),
      TestSealedStateKeys
    );
    const cleared = await clearDiscountCodeFromPayState({
      locale: "en-US",
      payStateToken: buildPayStateToken({
        orderId,
        quote: buildCoworkReservationQuote(reservationData, {
          discountQuote: discountedQuote,
        }),
        submittedCode: canonicalCode("SUMMER50"),
      }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CheckoutPricingServiceMock({
            clearDiscountCode: () =>
              Effect.succeed({
                kind: "cowork" as const,
                reservation: reservationData,
                quote: clearedQuote,
                changedKeys: {
                  sectionKeys: ["total"],
                  itemKeys: ["total:final"],
                },
              }),
          }),
          PayableCheckoutMock(() =>
            Effect.succeed(makeReservation(orderId))
          ).pipe(Layer.provide(TestSealedStateKeys)),
          tokenStore
        )
      ),
      Effect.runPromise
    );
    if (cleared.freshPayStateToken === undefined) {
      throw new Error(`Expected a cleared Pay state, got ${cleared.status}`);
    }
    const affirm = mock(() =>
      Effect.succeed({ quote: clearedQuote, commitment: emptyCommitment })
    );

    const beforeAcceptance = await createCheckoutHarness({
      orderId,
      affirm,
      payStateToken: cleared.freshPayStateToken,
    });
    const review = await Effect.runPromise(beforeAcceptance.effect);

    expect(review.status).toBe("pricing_changed");
    expect(beforeAcceptance.createHostedPaymentPage).not.toHaveBeenCalled();

    const accepted = await acceptPayStatePriceChange({
      locale: "en-US",
      payStateToken: cleared.freshPayStateToken,
    }).pipe(Effect.provide(tokenStore), Effect.runPromise);
    const afterAcceptance = await createCheckoutHarness({
      orderId,
      affirm,
      payStateToken: accepted.payStateToken,
    });
    const payment = await Effect.runPromise(afterAcceptance.effect);

    expect(payment.status).toBe("redirect");
    expect(afterAcceptance.createHostedPaymentPage).toHaveBeenCalled();
  });
});
