import { describe, expect, mock, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposRejected,
  DotyposReservationIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { NexiCorrelationIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Schema } from "effect";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CheckoutUnavailableError } from "@/features/checkout/backend/checkout/checkout-unavailable";
import { makeOfficePayRouteFixture } from "@/features/checkout/backend/checkout/office-pay-route.test-utils";
import type {
  PayableCheckoutReadError,
  PayableReservation,
} from "@/features/checkout/backend/checkout/payable-checkout.service";
import { PayableCheckoutMock } from "@/features/checkout/backend/checkout/payable-checkout.service.mock";
import {
  checkoutAttemptKeySchema,
  checkoutSessionIdSchema,
  checkoutSessionKeySchema,
} from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import type { Locale } from "@/features/i18n";
import { withCoworkProductFields } from "@/features/reservation/cowork-reservation-product";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationCheckoutStepQueryParam } from "@/features/reservation/reservation-checkout-step";
import {
  getCoworkReservationPath,
  getReservationStartPath,
} from "@/features/reservation/routes";
import type { ReservationCheckoutPeople } from "@/features/reservation-invitees/components/reservation-checkout-people";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import type { SearchParamsRecord } from "@/shared/utils";
import { instantStringSchema } from "@/shared/utils/temporal";

mock.module("server-only", () => ({}));
const areSavedPaymentMethodsEnabled = mock(async () => false);
const loadCheckoutCards = mock(async () => []);
const accountGates = await import(
  "@/features/account/server/account-release-gates.server"
);
mock.module("@/features/account/server/account-release-gates.server", () => ({
  ...accountGates,
  areSavedPaymentMethodsEnabled,
}));
const savedCards = await import(
  "@/features/account/backend/saved-card.service"
);
mock.module("@/features/account/backend/saved-card.service", () => ({
  ...savedCards,
  loadCheckoutCards,
}));
let qrPaymentsEnabled = false;
/** What the server answers when the page asks how the order can be paid. */
let publicPayment: { readonly kind: string } | undefined;
const payStateAuthorModule = await import(
  "@/features/checkout/backend/checkout/public-pay-state-author.server"
);
mock.module(
  "@/features/checkout/backend/checkout/public-pay-state-author.server",
  () => ({
    ...payStateAuthorModule,
    publicPayStateAuthorServices: Layer.empty,
    readPublicPayStatePayment: () => Effect.sync(() => publicPayment),
  })
);
const syntheticAccount = {
  accountKey: "synthetic-account",
  accountNumber: "123",
  bankCode: "0600",
};
const paymentAccountModule = await import(
  "@/features/checkout/backend/checkout/public-reservation-payment-account"
);
const { FioAccounts } = await import(
  "@/features/checkout/backend/fio/fio-accounts.service"
);
mock.module(
  "@/features/checkout/backend/checkout/public-reservation-payment-account",
  () => ({
    ...paymentAccountModule,
    publicReservationPaymentAccountServices: Layer.unwrap(
      Effect.sync(() =>
        Layer.merge(
          Layer.succeed(FioAccounts, {
            getReceivingAccount: () => undefined,
            getDefaultReceivingAccount: () => syntheticAccount,
            getReceivingAccountDisplay: () => syntheticAccount,
          }),
          paymentAccountModule.QrPaymentsReleaseGate.fromDecision(
            qrPaymentsEnabled
          )
        )
      )
    ),
  })
);

/** Configures the page's key ring as a value that doesn't parse. */
let keyRingMalformed = false;
const sealedStateKeysModule = await import(
  "@/shared/backend/sealed-state-keys.service"
);
class ConfigurableSealedStateKeys extends sealedStateKeysModule.SealedStateKeys {
  static Default = Layer.unwrap(
    Effect.sync(() =>
      SealedStateKeys.fromConfiguration(
        keyRingMalformed
          ? "malformed"
          : (process.env.CHECKOUT_PAY_STATE_KEYS ?? "")
      )
    )
  );
}
mock.module("@/shared/backend/sealed-state-keys.service", () => ({
  ...sealedStateKeysModule,
  SealedStateKeys: ConfigurableSealedStateKeys,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("cs-CZ"),
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));

/** Whether the held reservation behind the Pay state can still be paid. */
let reservationPayable = true;
/** Whether an AI agent booked it. */
let bookedByAgent = false;
/** The failure that keeps the page from reading the reservation, if any. */
let readFailure: PayableCheckoutReadError | undefined;
const payableCheckoutModule = await import(
  "@/features/checkout/backend/checkout/payable-checkout.service"
);
/** The held, unpaid reservation behind a payable Pay state. */
const heldReservation = (id: PayableReservation["id"]): PayableReservation => {
  const at = Temporal.Instant.from("2099-06-01T10:00:00.000Z");
  return withCoworkProductFields({
    id,
    passId: null,
    serviceDate: null,
    passDayTableId: null,
    passDayHoldRequestedAt: null,
    passDayHoldGeneration: null,
    checkoutSessionKey: checkoutSessionKeySchema.make(
      "checkout-session-synthetic"
    ),
    checkoutAttemptKey: checkoutAttemptKeySchema.make(
      "checkout-attempt-synthetic"
    ),
    correlationId: NexiCorrelationIdSchema.make("correlation-synthetic"),
    dotyposCustomerId: DotyposCustomerIdSchema.make("1001"),
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-reservation-id"
    ),
    activePaymentAttemptId: null,
    activeCustomerEmailDeliveryId: null,
    activeCustomerEmailDeliveryLocale: null,
    authorAccountId: customerAccountIdSchema.make("account-synthetic-author"),
    agentClientId: bookedByAgent
      ? customerAgentClientIdSchema.make("https://agent.example/client")
      : null,
    agentSelectionKey: null,
    reservationPurpose: null,
    reservationState: "held",
    paymentState: "not_started",
    fulfillmentState: "not_started",
    reservationDetails: {
      kind: "cowork",
      entryTier: "open-space",
      coffee: false,
    },
    reservationContactAttends: null,
    locale: "cs-CZ",
    paymentReturnTarget: null,
    reservationHoldExpiresAt: Temporal.Instant.from("2099-06-01T10:08:00.000Z"),
    reservationHoldExpiredAt: null,
    reservationCreatedAt: at,
    reservationConfirmedAt: null,
    reservationCancelledAt: null,
    cancellationCause: null,
    cancellationEmailSentAt: null,
    dotyposCancellationSeenAt: null,
    paidAt: null,
    fulfilledAt: null,
    fulfillmentFailedAt: null,
    failureCode: null,
    fulfillmentFailureCode: null,
    fulfillmentEmailFailed: false,
    holdOutcome: null,
    createdAt: at,
    updatedAt: at,
  });
};
const localPayableCheckout = PayableCheckoutMock((state) => {
  if (readFailure) return Effect.fail(readFailure);
  return reservationPayable
    ? Effect.succeed(heldReservation(state.orderId))
    : Effect.fail(
        new CheckoutUnavailableError({
          orderId: state.orderId,
          reason: "not_held",
          restartKind: state.reservation.kind,
        })
      );
}).pipe(Layer.provide(SealedStateKeys.Default));
mock.module(
  "@/features/checkout/backend/checkout/payable-checkout.service",
  () => ({ ...payableCheckoutModule, localPayableCheckout })
);

let discountCodeEntryEnabled = true;
mock.module("@/features/discounts/discount-code-entry.server", () => ({
  getDiscountCodeEntryEnabled: Effect.suspend(() =>
    Effect.succeed(discountCodeEntryEnabled)
  ),
}));

const officeCheckout = makeOfficePayRouteFixture();
const checkoutView = await import(
  "@/features/checkout/backend/checkout/pay-state-checkout-view"
);
mock.module(
  "@/features/checkout/backend/checkout/pay-state-checkout-view",
  () => ({
    ...checkoutView,
    checkoutPeopleSelectionForVisitorServices: officeCheckout.services,
  })
);

type LinkProps = { readonly href: string };
const flowLayout = await import(
  "@/features/checkout/components/checkout-flow-layout"
);
mock.module("@/features/checkout/components/checkout-flow-layout", () => ({
  ...flowLayout,
  CheckoutFlowLayout: ({
    children,
    stepLinks,
  }: {
    readonly children: ReactNode;
    readonly stepLinks?: {
      readonly chooseSpace: LinkProps;
      readonly contact: LinkProps;
    };
  }) => (
    <section
      data-choose-space={stepLinks?.chooseSpace.href}
      data-contact={stepLinks?.contact.href}
    >
      {children}
    </section>
  ),
}));
mock.module("@/features/checkout/components/checkout-pay-page", () => ({
  CheckoutPayPage: ({
    documents,
    discountCodeForm,
    earlyPerformanceRequestRequired,
    freshPayUrl,
    payStateToken,
    paymentStatusUrl,
    people,
    startPaymentAction,
    variant,
  }: {
    readonly documents: readonly { readonly hash: string }[];
    readonly discountCodeForm: ReactNode;
    readonly earlyPerformanceRequestRequired: boolean;
    readonly freshPayUrl?: string;
    readonly payStateToken?: string;
    readonly paymentStatusUrl?: string;
    readonly people?: ReservationCheckoutPeople;
    readonly startPaymentAction?: object;
    readonly variant: string;
  }) => (
    <article
      data-documents={documents.map(({ hash }) => hash).join()}
      data-early-performance={String(earlyPerformanceRequestRequired)}
      data-fresh-pay-url={freshPayUrl}
      data-offers-qr={String(Boolean(startPaymentAction))}
      data-pay-state-token={payStateToken}
      data-payment-status-url={paymentStatusUrl}
      data-booker-email={people?.contact.email}
      data-booker-name={people?.contact.name}
      data-invitee-email={people?.invitees[0]}
      data-variant={variant}
    >
      {discountCodeForm}
    </article>
  ),
}));
mock.module(
  "@/features/checkout/components/checkout-discount-code-form",
  () => ({
    CheckoutDiscountCodeForm: ({
      enabled,
      referralApplied,
      rejection,
    }: {
      readonly enabled: boolean;
      readonly referralApplied: boolean;
      readonly rejection?: string;
    }) => (
      <form
        data-enabled={String(enabled)}
        data-referral-applied={String(referralApplied)}
        data-rejection={rejection}
      />
    ),
  })
);
mock.module("@/shared/components/route-auto-refresh", () => ({
  RouteAutoRefresh: ({ refreshAt }: { readonly refreshAt: string }) => (
    <meta data-refresh-at={refreshAt} />
  ),
}));

const { default: LocalizedCheckoutPayPage, generateMetadata } = await import(
  "./page"
);
const { discountCodeErrorQueryParam, payStateTokenQueryParam } = await import(
  "@/features/checkout/backend/checkout"
);
const { buildSignedPayState, sealPayState } = await import(
  "@/features/checkout/backend/checkout/pay-state"
);

/** Seals a genuine cowork Pay state for a stay on `date`. */
const sealCoworkPayState = ({
  date,
  locale = "cs-CZ",
  changedKeys,
}: {
  readonly date: string;
  readonly locale?: Locale;
  readonly changedKeys?: {
    readonly sectionKeys: readonly string[];
    readonly itemKeys: readonly string[];
  };
}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reservation = Schema.decodeUnknownSync(
        normalizedCoworkReservationOrderSchema
      )({
        kind: "cowork",
        entryTier: "basic",
        date,
        coffee: false,
        name: "Ada Lovelace",
        email: testEmailAddress("ada"),
        phone: "+420777000111",
      });
      const quote = yield* buildCoworkReservationQuote({
        kind: "cowork",
        entryTier: reservation.entryTier,
        coffee: reservation.coffee,
      });
      const state = yield* buildSignedPayState({
        locale,
        reservation,
        quote,
        orderId: workspaceReservationIdSchema.make("reservation-id"),
        bookedAt: instantStringSchema.make("2026-06-01T09:58:00.000Z"),
        holdExpiresAt: instantStringSchema.make("2099-06-01T10:08:00.000Z"),
        checkoutSessionId: checkoutSessionIdSchema.make("session-id"),
      });
      return yield* sealPayState({
        ...state,
        ...(changedKeys && { changedKeys }),
      });
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

const distantDate = "2099-06-20";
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
const tomorrow = () =>
  Temporal.Now.plainDateISO("Europe/Prague").add({ days: 1 }).toString();

async function renderPayPage(searchParams: SearchParamsRecord) {
  const { prelude } = await prerender(
    await LocalizedCheckoutPayPage({
      searchParams: Promise.resolve(searchParams),
    }),
    { progressiveChunkSize: Number.POSITIVE_INFINITY }
  );
  return new Response(prelude).text();
}

/** The value of `attribute` on the first element that carries it. */
const attributeOf = (markup: string, attribute: string) =>
  new RegExp(`${attribute}="([^"]*)"`)
    .exec(markup)?.[1]
    ?.replaceAll("&amp;", "&");

/** Where the invalid-state card's restart button leads. */
const restartPathOf = (markup: string) =>
  /<a [^>]*href="([^"]*)"/.exec(markup)?.[1];

test("keeps the pay page out of search results without naming its URL", async () => {
  const metadata = await generateMetadata();

  expect(metadata.robots).toEqual({ index: false, follow: false });
  expect(metadata.alternates).toBeUndefined();
  expect(metadata.openGraph?.url).toBeUndefined();
});

describe("LocalizedCheckoutPayPage", () => {
  test("renders the held office list only for the Pay state's author", async () => {
    reservationPayable = true;
    const token = await officeCheckout.seal("cs-CZ");
    const query = { [payStateTokenQueryParam]: token };

    const authorMarkup = await renderPayPage(query);
    expect(attributeOf(authorMarkup, "data-variant")).toBe("pay");
    expect(attributeOf(authorMarkup, "data-booker-email")).toBe(
      officeCheckout.reservation.email
    );
    expect(attributeOf(authorMarkup, "data-booker-name")).toBe(
      officeCheckout.reservation.name
    );
    expect(attributeOf(authorMarkup, "data-invitee-email")).toBe(
      officeCheckout.inviteeEmail
    );

    officeCheckout.signInAsAnotherAccount();
    const otherMarkup = await renderPayPage(query);
    expect(otherMarkup).not.toContain(officeCheckout.inviteeEmail);
    expect(attributeOf(otherMarkup, "data-booker-email")).toBeUndefined();
  });

  test.each([false, true])(
    "loads saved cards only when released=%s",
    async (enabled) => {
      reservationPayable = true;
      const token = await sealCoworkPayState({ date: distantDate });
      loadCheckoutCards.mockClear();
      areSavedPaymentMethodsEnabled.mockResolvedValueOnce(enabled);
      const markup = await renderPayPage({ [payStateTokenQueryParam]: token });
      expect(attributeOf(markup, "data-variant")).toBe("pay");
      expect(loadCheckoutCards).toHaveBeenCalledTimes(enabled ? 1 : 0);
    }
  );

  test("offers no saved card for an agent's booking", async () => {
    reservationPayable = true;
    bookedByAgent = true;
    loadCheckoutCards.mockClear();
    areSavedPaymentMethodsEnabled.mockResolvedValue(true);
    const token = await sealCoworkPayState({ date: distantDate });
    await renderPayPage({ [payStateTokenQueryParam]: token }).finally(() => {
      bookedByAgent = false;
      areSavedPaymentMethodsEnabled.mockResolvedValue(false);
    });

    expect(loadCheckoutCards).not.toHaveBeenCalled();
  });

  test.each([
    { released: true, payment: { kind: "account" }, offered: true },
    { released: true, payment: { kind: "card_only" }, offered: false },
    { released: true, payment: undefined, offered: false },
    { released: false, payment: { kind: "account" }, offered: false },
  ])(
    "offers QR ($offered) as the server answers $payment while released=$released",
    async ({ released, payment, offered }) => {
      reservationPayable = true;
      qrPaymentsEnabled = released;
      publicPayment = payment;
      const token = await sealCoworkPayState({ date: distantDate });
      const markup = await renderPayPage({
        [payStateTokenQueryParam]: token,
      }).finally(() => {
        qrPaymentsEnabled = false;
        publicPayment = undefined;
      });

      expect(attributeOf(markup, "data-offers-qr")).toBe(String(offered));
    }
  );

  test("lets a customer pay for a held reservation", async () => {
    reservationPayable = true;
    discountCodeEntryEnabled = true;
    qrPaymentsEnabled = false;
    const token = await sealCoworkPayState({ date: distantDate });
    const markup = await renderPayPage({ [payStateTokenQueryParam]: token });

    expect(attributeOf(markup, "data-variant")).toBe("pay");
    expect(attributeOf(markup, "data-documents")).toBe(
      listPaymentSubmitDocuments(getPublishedPaymentDocuments("cs-CZ", false))
        .map(({ hash }) => hash)
        .join()
    );
    expect(attributeOf(markup, "data-offers-qr")).toBe("false");
    expect(attributeOf(markup, "data-pay-state-token")).toBe(token);
    expect(attributeOf(markup, "data-payment-status-url")).toStartWith(
      "/cs-CZ/reservation/status/"
    );
    expect(attributeOf(markup, "data-fresh-pay-url")).toBeUndefined();
    expect(attributeOf(markup, "data-enabled")).toBe("true");
    expect(attributeOf(markup, "data-referral-applied")).toBe("false");
    expect(attributeOf(markup, "data-early-performance")).toBe("false");
    expect(attributeOf(markup, "data-refresh-at")).toBeDefined();
    expect(attributeOf(markup, "data-choose-space")).toBe(
      getReservationStartPath(
        "cs-CZ",
        "cowork",
        new URLSearchParams({ [payStateTokenQueryParam]: token })
      )
    );
    expect(attributeOf(markup, "data-contact")).toBe(
      getReservationStartPath(
        "cs-CZ",
        "cowork",
        new URLSearchParams({
          [payStateTokenQueryParam]: token,
          [reservationCheckoutStepQueryParam]: "contact",
        })
      )
    );
  });

  test("asks for early performance on a stay inside the withdrawal period", async () => {
    reservationPayable = true;
    const token = await sealCoworkPayState({ date: tomorrow() });
    const markup = await renderPayPage({ [payStateTokenQueryParam]: token });

    expect(attributeOf(markup, "data-early-performance")).toBe("true");
    expect(attributeOf(markup, "data-refresh-at")).toBeUndefined();
  });

  test("shows a changed price with a fresh Pay link instead of payment", async () => {
    reservationPayable = true;
    const token = await sealCoworkPayState({
      date: distantDate,
      changedKeys: { sectionKeys: ["total"], itemKeys: [] },
    });
    const markup = await renderPayPage({ [payStateTokenQueryParam]: token });

    expect(attributeOf(markup, "data-variant")).toBe("pricingChanged");
    expect(attributeOf(markup, "data-pay-state-token")).toBeUndefined();
    expect(attributeOf(markup, "data-fresh-pay-url")).toContain(
      `${payStateTokenQueryParam}=`
    );
  });

  test("passes a rejected discount code back to a disabled form", async () => {
    reservationPayable = true;
    discountCodeEntryEnabled = false;
    const token = await sealCoworkPayState({ date: distantDate });
    const markup = await renderPayPage({
      [payStateTokenQueryParam]: token,
      [discountCodeErrorQueryParam]: "unavailable",
    });

    expect(attributeOf(markup, "data-enabled")).toBe("false");
    expect(attributeOf(markup, "data-rejection")).toBe("unavailable");
    discountCodeEntryEnabled = true;
  });

  test("restarts an order without a usable Pay state", async () => {
    reservationPayable = true;
    const otherLocaleToken = await sealCoworkPayState({
      date: distantDate,
      locale: "en-US",
    });

    const missing = await renderPayPage({});
    const unreadable = await renderPayPage({
      [payStateTokenQueryParam]: "not-a-pay-state",
    });
    const otherLocale = await renderPayPage({
      [payStateTokenQueryParam]: otherLocaleToken,
    });

    for (const markup of [missing, unreadable, otherLocale]) {
      expect(attributeOf(markup, "data-variant")).toBeUndefined();
    }
    expect(restartPathOf(missing)).toBe(getCoworkReservationPath("cs-CZ"));
    expect(restartPathOf(unreadable)).toBe(getCoworkReservationPath("cs-CZ"));
    expect(restartPathOf(otherLocale)).toBe(
      getReservationStartPath("cs-CZ", "cowork")
    );
  });

  test("restarts an order when its key ring can't be read", async () => {
    reservationPayable = true;
    const token = await sealCoworkPayState({ date: distantDate });
    keyRingMalformed = true;
    const markup = await renderPayPage({
      [payStateTokenQueryParam]: token,
    }).finally(() => {
      keyRingMalformed = false;
    });

    expect(attributeOf(markup, "data-variant")).toBeUndefined();
    expect(restartPathOf(markup)).toBe(getCoworkReservationPath("cs-CZ"));
  });

  test("restarts an order whose reservation is no longer held", async () => {
    reservationPayable = false;
    const token = await sealCoworkPayState({ date: distantDate });
    const markup = await renderPayPage({ [payStateTokenQueryParam]: token });

    expect(attributeOf(markup, "data-variant")).toBeUndefined();
    expect(restartPathOf(markup)).toBe(
      getReservationStartPath("cs-CZ", "cowork")
    );
    reservationPayable = true;
  });

  test.each([
    ["Dotypos is unavailable", dotyposUnavailable],
    ["the database is unavailable", databaseUnavailable],
  ])(
    "offers the same link again, with its code error, while %s",
    async (_case, failure) => {
      const token = await sealCoworkPayState({ date: distantDate });
      const query = {
        [payStateTokenQueryParam]: token,
        [discountCodeErrorQueryParam]: "not-checked",
      };
      readFailure = failure;
      const markup = await renderPayPage(query).finally(() => {
        readFailure = undefined;
      });

      // Nothing can be paid, and the link isn't called expired.
      expect(attributeOf(markup, "data-variant")).toBeUndefined();
      const retryPath = restartPathOf(markup)?.replaceAll("&amp;", "&");
      const retry = new URL(retryPath ?? "", "https://deskohub.test");
      expect(retry.pathname).toBe("/cs-CZ/checkout/pay");
      expect(Object.fromEntries(retry.searchParams)).toEqual(query);

      const recovered = await renderPayPage(
        Object.fromEntries(retry.searchParams)
      );
      expect(attributeOf(recovered, "data-variant")).toBe("pay");
      expect(attributeOf(recovered, "data-pay-state-token")).toBe(token);
      expect(attributeOf(recovered, "data-rejection")).toBe("not-checked");
    }
  );

  test("restarts an order whose reservation Dotypos no longer has", async () => {
    const token = await sealCoworkPayState({ date: distantDate });
    readFailure = new DotyposRejected({
      operation: "getReservationStatus",
      request: "reservation.status",
      reason: "not-found",
    });
    const markup = await renderPayPage({
      [payStateTokenQueryParam]: token,
    }).finally(() => {
      readFailure = undefined;
    });

    expect(attributeOf(markup, "data-variant")).toBeUndefined();
    expect(restartPathOf(markup)).toBe(
      getReservationStartPath("cs-CZ", "cowork")
    );
  });
});
