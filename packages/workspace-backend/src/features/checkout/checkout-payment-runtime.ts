import { NexiCurrencySchema } from "@deskohub/nexi";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { isEarlyPerformanceRequestRequired } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Config, Duration, Effect, Layer, Option, Redacted } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  collectQueuePublications,
  retryingQueuePublisher,
} from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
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
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentPageProviderStatus } from "./backend/checkout/payment-page-provider-status";
import { FioAccountPollRepository } from "./backend/fio/fio-account-poll.repository";
import { FioAccounts } from "./backend/fio/fio-accounts.service";
import { FioPollWake } from "./backend/fio/fio-poll-wake.service";
import {
  PaidFulfillmentQueueError,
  PaidFulfillmentQueueService,
} from "./backend/fulfillment/paid-fulfillment-queue.service";
import {
  checkoutWebhooksOrigin,
  makeCheckoutCallbackUrls,
} from "./backend/payment/checkout-callback-urls";
import { makeMockPaymentProvider } from "./backend/payment/mock-payment-provider";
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
} from "./backend/payment/payment-provider";
import { selectCheckoutPaymentProvider } from "./backend/payment/payment-provider-selection";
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
  checkoutNexiService,
  reservationPaymentAccount,
} from "./reopen-payment-page-rpc";

/** Enqueues fulfillment of a paid order, once per order and replaced invoice. */
export const enqueuePaidFulfillment = ({
  orderId,
  replacesInvoiceId,
}: {
  readonly orderId: WorkspaceReservationId;
  readonly replacesInvoiceId?: string | undefined;
}) =>
  Effect.flatMap(QueuePublisher, (publisher) =>
    publisher.publish({
      topic: "workspace-paid-fulfillment",
      message: { orderId },
      options: {
        idempotencyKey: replacesInvoiceId
          ? `paid-fulfillment:${orderId}:replacing:${replacesInvoiceId}`
          : `paid-fulfillment:${orderId}`,
      },
    })
  ).pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) =>
        new PaidFulfillmentQueueError({
          message: "Paid fulfillment could not be enqueued.",
          cause,
        })
    )
  );

/** Wakes the Fio account poll for one delivery. */
export const publishFioPollWake = (job: {
  readonly accountKey: string;
  readonly deliveryId: string;
}) =>
  Effect.flatMap(QueuePublisher, (publisher) =>
    publisher.publish({
      topic: "workspace-fio-account-poll",
      message: job,
      options: { idempotencyKey: job.deliveryId },
    })
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () =>
        new QueueMessageSendError({ topic: "workspace-fio-account-poll" }),
    })
  );

/** Enqueues recovery of a payment that settled after its order lapsed. */
export const enqueueLatePaymentRecovery = ({
  paymentAttemptId,
}: {
  readonly paymentAttemptId: PaymentAttemptId;
}) =>
  Effect.flatMap(QueuePublisher, (publisher) =>
    publisher.publish({
      topic: "workspace-late-payment-recovery",
      message: { paymentAttemptId },
      options: {
        idempotencyKey: `late-payment-recovery:${paymentAttemptId}`,
      },
    })
  ).pipe(Effect.asVoid);

export const queueServices = (publisher: Layer.Layer<QueuePublisher>) =>
  Layer.merge(
    Layer.succeed(PaidFulfillmentQueueService, {
      enqueue: (input) =>
        enqueuePaidFulfillment(input).pipe(Effect.provide(publisher)),
    }),
    FioPollWake.withPublication((job) =>
      publishFioPollWake(job).pipe(Effect.provide(publisher))
    ).pipe(Layer.provide(FioAccountPollRepository.Default))
  );

/** Fulfills a paid reservation order in the calling process. */
export type ReservationFulfillmentRun = (
  orderId: WorkspaceReservationId
) => Effect.Effect<void, Error>;

/**
 * The order payment handlers. Reservations always settle here; pass
 * purchases only where their runtime passes in a handler for them.
 *
 * Without `fulfillReservation`, the reservation handler's own fulfillment
 * enqueues the order, for runtimes whose publisher collects the messages for
 * the caller or, as for the Nexi webhook, sends them during the step. A
 * process that publishes to Cloud Tasks itself passes a run, so a zero-total
 * payment fulfills synchronously and a rejected enqueue falls back to
 * fulfillment that does not depend on the same queue.
 */
export const orderHandlers = <E = never, R = never>(
  publisher: Layer.Layer<QueuePublisher>,
  options: {
    readonly passPurchase?: Effect.Effect<
      NonNullable<HandlersByKind["pass-purchase"]>,
      E,
      R
    >;
    readonly fulfillReservation?: ReservationFulfillmentRun;
  } = {}
) =>
  Layer.effect(
    OrderPaymentHandlers,
    Effect.gen(function* () {
      const { passPurchase, fulfillReservation } = options;
      const fulfillment = yield* PaidFulfillmentQueueService;
      const reservation = yield* makeReservationOrderPaymentHandler({
        fulfill:
          fulfillReservation ??
          ((orderId: WorkspaceReservationId) =>
            fulfillment.enqueue({ orderId })),
        enqueueRecovery: (input: { paymentAttemptId: PaymentAttemptId }) =>
          enqueueLatePaymentRecovery(input).pipe(Effect.provide(publisher)),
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
  Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault(""),
    Effect.map((stage) =>
      stage === "preview" || stage === "sandbox" ? requested : "nexi"
    )
  );

export const getProviderRuntime = Effect.fnUntraced(function* (
  requested: PaymentProviderMode
) {
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  const timeout = getNexiRequestTimeoutMilliseconds(stage);
  const mode = yield* checkoutPaymentMode(requested);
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
  const mock =
    mode === "nexi"
      ? undefined
      : yield* makeMockPaymentProvider(Effect.succeed(true));
  const providers = Layer.succeed(PaymentProviders, {
    activeProviders: mock ? ["nexi", "mock"] : ["nexi"],
    selectForCustomer: (customer, retried) =>
      Effect.succeed(selectCheckoutPaymentProvider(mode, customer, retried)),
    forAttempt: (provider) => (provider === "mock" && mock ? mock : nexi),
  });
  return { providers, mode, timeout };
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

/**
 * What finalizing a provider payment outside checkout needs: the payment
 * providers, the order payment handlers, and the provider status lookups.
 * Queue messages are collected into `publications` for the caller to
 * publish, and `timeout` bounds one provider request.
 */
export const paymentFinalizationRuntime = (input: {
  readonly provider: PaymentProviderMode;
  readonly analytics: ICheckoutAnalytics;
  readonly publications: QueuePublication[];
}) =>
  Effect.map(getProviderRuntime(input.provider), ({ providers, timeout }) => {
    const publisher = collectQueuePublications(input.publications);
    return {
      timeout: Duration.millis(timeout),
      layer: Layer.mergeAll(
        orderHandlers(publisher),
        PaymentPageProviderStatus.withVerificationTimeout(
          Duration.millis(timeout)
        ),
        Layer.succeed(CheckoutAnalytics, input.analytics)
      ).pipe(
        Layer.provide(queueServices(publisher)),
        Layer.provideMerge(providers)
      ),
    };
  });

export const checkoutPaymentRuntime = (input: {
  readonly provider: PaymentProviderMode;
  readonly release: Parameters<typeof checkoutDiscountRuntime>[0] & {
    readonly coworkPasses: boolean;
  };
  readonly legalEvidence: Parameters<
    typeof makeCheckoutServiceLayer
  >[0]["legalEvidence"];
  readonly analytics: ICheckoutAnalytics;
  /** Collects the queue messages the caller publishes after the call. */
  readonly publications: QueuePublication[];
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { providers, timeout } = yield* getProviderRuntime(input.provider);
      const urls = yield* getCheckoutUrls;
      const publisher = collectQueuePublications(input.publications);
      const snapshot = AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      );
      const checkout = makeCheckoutServiceLayer({
        ...urls,
        earlyPerformanceRequired: isEarlyPerformanceRequestRequired,
        legalEvidence: input.legalEvidence,
        accountingSnapshot: makeAccountingDocumentSnapshot,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            LegalEvidenceEventRepository.Default,
            SavedCardContractRepository.Default,
            CustomerAccountSections.Default,
            Layer.succeed(CheckoutAnalytics, input.analytics),
            orderHandlers(publisher),
            PaymentPageProviderStatus.withVerificationTimeout(
              Duration.millis(timeout)
            ),
            checkoutDiscountRuntime(input.release),
            Layer.succeed(CoworkPassesReleaseGate, {
              isOpen: Effect.succeed(input.release.coworkPasses),
              decision: Effect.succeed(input.release.coworkPasses),
            })
          )
        ),
        Layer.provideMerge(PayableCheckout.Default),
        Layer.provide(queueServices(publisher)),
        Layer.provideMerge(PaymentLifecycleRepository.Default),
        Layer.provideMerge(snapshot)
      );
      return Layer.mergeAll(
        checkout,
        CustomerAccountReservationOwnership.Default,
        FioAccounts.Default
      ).pipe(
        Layer.provideMerge(reservationPaymentAccount),
        Layer.provideMerge(
          Layer.mergeAll(
            WorkspaceReservationRepository.Default,
            PaymentAttemptRepository.Default,
            QrPaymentRepository.Default,
            LatePaymentRecoveryRepository.Default
          )
        ),
        Layer.provideMerge(providers),
        Layer.provideMerge(SealedStateKeys.Default),
        Layer.provide(checkoutAccountAuthentication),
        Layer.provide(ContainerDotypos)
      );
    })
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
      const { providers } = yield* getProviderRuntime(input.provider);
      const publisher = retryingQueuePublisher(yield* QueuePublisher);
      const dotyposConfigured = yield* Config.option(
        Config.String("DOTYPOS_API_URL")
      );
      const dotypos =
        input.provider === "mock" && Option.isNone(dotyposConfigured)
          ? Layer.empty
          : ContainerDotypos;
      return orderHandlers(publisher, {
        passPurchase: makeWorkerPassPurchaseOrderPaymentHandler,
      }).pipe(
        Layer.provide(queueServices(publisher)),
        Layer.provideMerge(PaymentLifecycleRepository.Default),
        Layer.provide(
          AccountingDocumentSnapshots.Default.pipe(
            Layer.provide(AccountingSnapshotKeyService.Default)
          )
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            WorkspaceReservationRepository.Default,
            PaymentAttemptRepository.Default,
            LatePaymentRecoveryRepository.Default,
            Layer.succeed(CheckoutAnalytics, input.analytics)
          )
        ),
        Layer.provideMerge(providers),
        Layer.provide(dotypos)
      );
    })
  );
