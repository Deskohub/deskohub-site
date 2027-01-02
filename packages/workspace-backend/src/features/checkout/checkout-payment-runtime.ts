import { NexiCurrencySchema } from "@deskohub/nexi";
import { isEarlyPerformanceRequestRequired } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Config, Duration, Effect, Layer, Option, Redacted } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  collectQueuePublications,
  retryingQueuePublisher,
} from "../../shared/backend/queue/collected-queue-publisher";
import {
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { makeWorkerPassPurchaseOrderPaymentHandler } from "../../workers/pass-purchase-order-payment-handler";
import { CustomerAccountReservationOwnership } from "../account/backend/customer-account-reservation-ownership";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { SavedCardContractRepository } from "../account/backend/saved-card/saved-card-contract.repository";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { makeAccountingDocumentSnapshot } from "../accounting/reservation-accounting-snapshot";
import { findOrderKind } from "../order/backend/order-kind";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "./backend/analytics/checkout-analytics.service";
import { makeCheckoutServiceLayer } from "./backend/checkout/checkout.service";
import { CheckoutError } from "./backend/checkout/checkout-error";
import type { CheckoutPricingService } from "./backend/checkout/checkout-pricing.service";
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentPageProviderStatus } from "./backend/checkout/payment-page-provider-status";
import { FioAccountPollRepository } from "./backend/fio/fio-account-poll.repository";
import { FioAccounts } from "./backend/fio/fio-accounts.service";
import { fioPollWake } from "./backend/fio/fio-poll-queue";
import { PaidFulfillmentQueueService } from "./backend/fulfillment/paid-fulfillment-queue-publication";
import {
  checkoutWebhooksOrigin,
  makeCheckoutCallbackUrls,
} from "./backend/payment/checkout-callback-urls";
import { LatePaymentRecoveryQueueService } from "./backend/payment/late-payment-recovery-queue.service";
import { makeNexiPaymentProvider } from "./backend/payment/nexi-payment-provider";
import { getNexiRequestTimeoutMilliseconds } from "./backend/payment/nexi-request-timeout";
import {
  type HandlersByKind,
  OrderPaymentHandlers,
} from "./backend/payment/order-payment-handlers.service";
import {
  type PaymentProviderAdapter,
  PaymentProviderError,
  type PaymentProviderMode,
  PaymentProviders,
  unavailablePaymentProvider,
} from "./backend/payment/payment-provider";
import { selectCheckoutPaymentProvider } from "./backend/payment/payment-provider-selection";
import {
  testPaymentProvider,
  unavailableMockProvider,
} from "./backend/payment/payment-providers";
import { makeStartPaymentSession } from "./backend/payment/payment-session";
import { makeReservationOrderPaymentHandler } from "./backend/payment/reservation-order-payment-handler";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "./backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "./backend/repositories/qr-payment.repository";
import {
  checkoutAccountAuthentication,
  checkoutDiscountRuntime,
} from "./checkout-discount-runtime";
import {
  type CheckoutPaymentSource,
  checkoutNexiService,
  checkoutPaymentSelection,
  hostPaymentProvider,
  installedMockPaymentProvider,
} from "./checkout-payment-lookup";
import type { CheckoutRelease } from "./checkout-release-decision";
import { reservationPaymentAccount } from "./reopen-payment-page-rpc";

/** The queues a payment step follows up on, over one publisher. */
const paymentQueues = <R>(publisher: Layer.Layer<QueuePublisher, never, R>) =>
  Layer.mergeAll(
    PaidFulfillmentQueueService.Default,
    LatePaymentRecoveryQueueService.Default,
    fioPollWake.pipe(Layer.provide(FioAccountPollRepository.Default))
  ).pipe(Layer.provide(publisher));

/** Fulfills a paid reservation order in the calling process. */
export type ReservationFulfillmentRun = (
  orderId: WorkspaceReservationId
) => Effect.Effect<void, Error>;

type PassPaymentHandler<E, R> = Effect.Effect<
  NonNullable<HandlersByKind["pass-purchase"]>,
  E,
  R
>;

/**
 * The real differences between the surfaces that take payments. Everything
 * else checkout, payment status and settlement run with is assembled here, so
 * no surface can leave a payment service out or build it another way.
 */
export interface PaymentChannel<AE, AR, PE = never, PR = never, HR = never> {
  /** Use the requested mode or the host's provider for steps without a choice. */
  readonly provider: CheckoutPaymentSource;
  /** Collects follow-up messages for the caller, or sends them at once. */
  readonly publisher: Layer.Layer<QueuePublisher, never, HR>;
  readonly analytics: Layer.Layer<CheckoutAnalytics, AE, AR>;
  /**
   * How a paid reservation is fulfilled when its queue message isn't enough:
   * a zero-total payment, or a rejected enqueue. `"queued"` enqueues it, for
   * a publisher that collects the messages or, as for a webhook, whose
   * failure the provider answers with another delivery. A process that
   * publishes to Cloud Tasks itself passes a run that doesn't depend on the
   * same queue.
   */
  readonly fulfillReservation:
    | "queued"
    | Effect.Effect<ReservationFulfillmentRun, never, HR>;
  /** Choose where to deliver a pass only after verifying the payment host. */
  readonly passPurchase?: (host: {
    readonly installed: boolean;
  }) => PassPaymentHandler<PE, PR>;
}

/** The order payment handlers: reservations always, pass purchases if given. */
export const orderPaymentHandlers = <PE = never, PR = never, HR = never>({
  fulfillReservation,
  passPurchase,
}: {
  readonly fulfillReservation:
    | "queued"
    | Effect.Effect<ReservationFulfillmentRun, never, HR>;
  readonly passPurchase?: PassPaymentHandler<PE, PR> | undefined;
}) =>
  Layer.effect(
    OrderPaymentHandlers,
    Effect.gen(function* () {
      const fulfillments = yield* PaidFulfillmentQueueService;
      const recoveries = yield* LatePaymentRecoveryQueueService;
      const reservation = yield* makeReservationOrderPaymentHandler({
        fulfill:
          fulfillReservation === "queued"
            ? (orderId) => fulfillments.enqueue({ orderId })
            : yield* fulfillReservation,
        enqueueRecovery: recoveries.enqueue,
      });
      const passHandler = passPurchase ? yield* passPurchase : undefined;
      const context = yield* Effect.context<WorkspaceDatabase>();
      return OrderPaymentHandlers.make(
        passHandler
          ? { reservation, "pass-purchase": passHandler }
          : { reservation },
        (orderId) => findOrderKind(orderId).pipe(Effect.provideContext(context))
      );
    })
  );

export const checkoutPaymentMode = (requested: PaymentProviderMode) =>
  Effect.map(checkoutPaymentSelection(requested), ({ mode }) => mode);

export const unavailablePreviewNexi = unavailablePaymentProvider(
  "nexi_hpp_create_unconfirmed",
  "Nexi is unavailable on an installed preview."
);

export const getProviderRuntime = Effect.fnUntraced(function* (
  requested: CheckoutPaymentSource
) {
  const { stage, mode, installed } = yield* checkoutPaymentSelection(requested);
  const timeout = getNexiRequestTimeoutMilliseconds(stage);
  if (installed) {
    const mock = yield* installedMockPaymentProvider;
    const providers = Layer.succeed(PaymentProviders, {
      activeProviders: ["mock"],
      selectForCustomer: () => Effect.succeed("mock"),
      forAttempt: (provider) =>
        provider === "mock" ? mock : unavailablePreviewNexi,
    });
    return { providers, mode, timeout, installed };
  }
  const loadNexi = Effect.gen(function* () {
    const origin = yield* Config.String("NEXI_API_ORIGIN");
    const sandbox = URL.parse(origin)?.hostname === "xpaysandbox.nexigroup.com";
    const currency =
      stage !== "production" && sandbox
        ? Option.getOrUndefined(
            yield* Config.option(
              Config.schema(
                NexiCurrencySchema,
                "NEXI_CHECKOUT_CURRENCY_OVERRIDE"
              )
            )
          )
        : undefined;
    return yield* makeNexiPaymentProvider(currency).pipe(
      Effect.provide(checkoutNexiService(timeout))
    );
  });
  const readError = (cause: unknown) =>
    new PaymentProviderError({
      message: "Nexi payment could not be read.",
      cause,
    });
  const nexi: PaymentProviderAdapter = {
    unconfirmedSessionFailureCode: "nexi_hpp_create_unconfirmed",
    prepareSession: (input) =>
      loadNexi.pipe(
        Effect.mapError(
          (cause) =>
            new CheckoutError({
              code: "checkout_failed",
              message: "Nexi checkout could not be configured.",
              cause,
            })
        ),
        Effect.flatMap((provider) => provider.prepareSession(input))
      ),
    lookup: (input) =>
      loadNexi.pipe(
        Effect.mapError(readError),
        Effect.flatMap((provider) => provider.lookup(input))
      ),
    verify: (input) =>
      loadNexi.pipe(
        Effect.mapError(readError),
        Effect.flatMap((provider) => provider.verify(input))
      ),
  };
  const mock = mode === "nexi" ? undefined : yield* testPaymentProvider;
  const providers = Layer.succeed(PaymentProviders, {
    activeProviders: mock ? ["nexi", "mock"] : ["nexi"],
    selectForCustomer: (customer, retried) =>
      Effect.succeed(selectCheckoutPaymentProvider(mode, customer, retried)),
    forAttempt: (provider) =>
      provider === "nexi" ? nexi : (mock ?? unavailableMockProvider),
  });
  return { providers, mode, timeout, installed };
});

export const getCheckoutUrls = Effect.gen(function* () {
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  const origin = yield* Config.String("WORKSPACE_PUBLIC_ORIGIN");
  const webhooksOrigin = yield* checkoutWebhooksOrigin;
  const bypass = yield* Config.option(
    Config.Redacted("VERCEL_AUTOMATION_BYPASS_SECRET")
  );
  const urls = makeCheckoutCallbackUrls({
    origin,
    webhooksOrigin,
    bypassSecret:
      stage === "preview" && Option.isSome(bypass)
        ? Redacted.value(bypass.value)
        : undefined,
  });
  const paymentSession = makeStartPaymentSession(
    (provider) => Effect.sync(() => urls.notificationUrl(provider)),
    (...args) => Effect.sync(() => urls.payReturnUrl(...args))
  );
  const reservationStatusPath: Parameters<
    typeof makeCheckoutServiceLayer
  >[0]["reservationStatusPath"] = urls.reservationStatusPath;
  return { paymentSession, reservationStatusPath, urls };
});

const accountingSnapshots = AccountingDocumentSnapshots.Default.pipe(
  Layer.provide(AccountingSnapshotKeyService.Default)
);

/** The stored orders, attempts and recoveries every payment step reads. */
export const paymentRecords = Layer.mergeAll(
  PaymentLifecycleRepository.Default,
  WorkspaceReservationRepository.Default,
  PaymentAttemptRepository.Default,
  QrPaymentRepository.Default,
  LatePaymentRecoveryRepository.Default
).pipe(Layer.provideMerge(accountingSnapshots));

/**
 * What settles a payment on any surface: the payment providers, the order
 * payment handlers, the queues they follow up on, provider status lookups
 * and analytics. `timeout` bounds one provider request.
 */
export const paymentFinalizationRuntime = <
  AE,
  AR,
  PE = never,
  PR = never,
  HR = never,
>(
  channel: PaymentChannel<AE, AR, PE, PR, HR>
) =>
  Effect.map(getProviderRuntime(channel.provider), (runtime) => {
    const timeout = Duration.millis(runtime.timeout);
    return {
      timeout,
      installed: runtime.installed,
      layer: Layer.merge(
        orderPaymentHandlers({
          fulfillReservation: channel.fulfillReservation,
          passPurchase: channel.passPurchase?.({
            installed: runtime.installed,
          }),
        }),
        PaymentPageProviderStatus.withVerificationTimeout(timeout)
      ).pipe(
        Layer.provideMerge(channel.analytics),
        Layer.provideMerge(paymentQueues(channel.publisher)),
        Layer.provideMerge(runtime.providers)
      ),
    };
  });

/**
 * The checkout service with every payment service it runs on. A surface
 * passes its payment channel and what it knows about the customer: who is
 * signed in, what the order costs, and whether passes are released.
 */
export const checkoutServices = <
  AE,
  AR,
  HR,
  CE,
  CR,
  PricingE,
  PricingR,
  ReleaseE,
  ReleaseR,
>(input: {
  readonly channel: PaymentChannel<AE, AR, never, never, HR>;
  readonly signedInCustomer: Layer.Layer<CustomerAccountSections, CE, CR>;
  readonly pricing: Layer.Layer<CheckoutPricingService, PricingE, PricingR>;
  readonly passRelease: Layer.Layer<
    CoworkPassesReleaseGate,
    ReleaseE,
    ReleaseR
  >;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const payments = yield* paymentFinalizationRuntime(input.channel);
      const urls = yield* getCheckoutUrls;
      return makeCheckoutServiceLayer({
        ...urls,
        earlyPerformanceRequired: isEarlyPerformanceRequestRequired,
        accountingSnapshot: makeAccountingDocumentSnapshot,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            LegalEvidenceEventRepository.Default,
            SavedCardContractRepository.Default,
            input.signedInCustomer,
            input.pricing,
            input.passRelease
          )
        ),
        Layer.provideMerge(
          Layer.merge(PayableCheckout.Default, FioAccounts.Default)
        ),
        Layer.provideMerge(payments.layer),
        Layer.provideMerge(paymentRecords),
        Layer.provideMerge(SealedStateKeys.Default),
        Layer.provide(ContainerDotypos)
      );
    })
  );

interface WebsitePaymentStep {
  readonly analytics: ICheckoutAnalytics;
  /** Collects the queue messages the caller publishes after the call. */
  readonly publications: QueuePublication[];
}

/** A website step's messages and analytics leave after the step. */
export const websiteHostPaymentChannel = (input: WebsitePaymentStep) =>
  ({
    provider: hostPaymentProvider,
    publisher: collectQueuePublications(input.publications),
    analytics: Layer.succeed(CheckoutAnalytics, input.analytics),
    fulfillReservation: "queued",
  }) as const;

export const websitePaymentChannel = (
  input: WebsitePaymentStep & { readonly provider: PaymentProviderMode }
) => ({
  ...websiteHostPaymentChannel(input),
  provider: input.provider,
});

/** The website's checkout, for the customer its session names. */
export const checkoutPaymentRuntime = (
  input: Parameters<typeof websitePaymentChannel>[0] & {
    readonly release: CheckoutRelease;
  }
) =>
  Layer.merge(
    checkoutServices({
      channel: websitePaymentChannel(input),
      signedInCustomer: CustomerAccountSections.Default.pipe(
        Layer.provide(checkoutAccountAuthentication)
      ),
      pricing: checkoutDiscountRuntime(input.release),
      passRelease: CoworkPassesReleaseGate.fromDecision(
        input.release.coworkPasses
      ),
    }),
    CustomerAccountReservationOwnership.Default
  ).pipe(
    Layer.provideMerge(reservationPaymentAccount),
    Layer.provide(SealedStateKeys.Default),
    Layer.provide(ContainerDotypos)
  );

/**
 * What settles a provider-reported payment: the order payment handlers and
 * providers. Each follow-up message is queued before the step that needs it
 * succeeds, so a notification whose message can't be queued fails and stays
 * open for the provider's next delivery. Pass purchases settle here for every
 * provider, so no caller needs a local fallback for them.
 */
export const paymentSettlementRuntime = (input: {
  readonly provider: PaymentProviderMode;
  readonly analytics: ICheckoutAnalytics;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const payments = yield* paymentFinalizationRuntime({
        provider: input.provider,
        publisher: retryingQueuePublisher(yield* QueuePublisher),
        analytics: Layer.succeed(CheckoutAnalytics, input.analytics),
        fulfillReservation: "queued",
        passPurchase: () => makeWorkerPassPurchaseOrderPaymentHandler,
      });
      const dotypos =
        payments.installed ||
        input.provider !== "mock" ||
        Option.isSome(yield* Config.option(Config.String("DOTYPOS_API_URL")))
          ? ContainerDotypos
          : Layer.empty;
      return payments.layer.pipe(
        Layer.provideMerge(paymentRecords),
        Layer.provide(dotypos)
      );
    })
  );
