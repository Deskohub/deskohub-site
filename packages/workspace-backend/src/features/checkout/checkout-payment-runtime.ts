import { NexiCurrencySchema } from "@deskohub/nexi";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { passPaymentReturnTargetParam } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import { isEarlyPerformanceRequestRequired } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Config, Duration, Effect, Layer, Option, Redacted } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CustomerAccountReservationOwnership } from "../account/backend/customer-account-reservation-ownership";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { readAccountingSnapshotKeys } from "../accounting/accounting-snapshot-key.service";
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
import { makeMockPaymentProvider } from "./backend/payment/mock-payment-provider";
import { makeNexiPaymentProvider } from "./backend/payment/nexi-payment-provider";
import { getNexiRequestTimeoutMilliseconds } from "./backend/payment/nexi-request-timeout";
import { OrderPaymentHandlers } from "./backend/payment/order-payment-handlers.service";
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

const queueServices = Layer.unwrap(
  Effect.map(QueuePublisher, (publisher) =>
    Layer.merge(
      Layer.succeed(PaidFulfillmentQueueService, {
        enqueue: ({ orderId, replacesInvoiceId }) =>
          publisher
            .publish({
              topic: "workspace-paid-fulfillment",
              message: { orderId },
              options: {
                idempotencyKey: replacesInvoiceId
                  ? `paid-fulfillment:${orderId}:replacing:${replacesInvoiceId}`
                  : `paid-fulfillment:${orderId}`,
              },
            })
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new PaidFulfillmentQueueError({
                    message: "Paid fulfillment could not be enqueued.",
                    cause,
                  })
              )
            ),
      }),
      FioPollWake.withPublication((job) =>
        publisher
          .publish({
            topic: "workspace-fio-account-poll",
            message: job,
            options: { idempotencyKey: job.deliveryId },
          })
          .pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(5),
              orElse: () =>
                new QueueMessageSendError({
                  topic: "workspace-fio-account-poll",
                }),
            })
          )
      ).pipe(Layer.provide(FioAccountPollRepository.Default))
    )
  )
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));

const orderHandlers = Layer.effect(
  OrderPaymentHandlers,
  Effect.gen(function* () {
    const publisher = yield* QueuePublisher;
    const fulfillment = yield* PaidFulfillmentQueueService;
    const reservation = yield* makeReservationOrderPaymentHandler({
      fulfill: (orderId: WorkspaceReservationId) =>
        fulfillment.enqueue({ orderId }),
      enqueueRecovery: ({
        paymentAttemptId,
      }: {
        paymentAttemptId: PaymentAttemptId;
      }) =>
        publisher
          .publish({
            topic: "workspace-late-payment-recovery",
            message: { paymentAttemptId },
            options: {
              idempotencyKey: `late-payment-recovery:${paymentAttemptId}`,
            },
          })
          .pipe(Effect.asVoid),
    });
    const context = yield* Effect.context<WorkspaceDatabase>();
    return OrderPaymentHandlers.make({ reservation }, (orderId) =>
      findOrderKind(orderId).pipe(Effect.provideContext(context))
    );
  })
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));

export const checkoutPaymentMode = (requested: PaymentProviderMode) =>
  Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault(""),
    Effect.map((stage) =>
      stage === "preview" || stage === "sandbox" ? requested : "nexi"
    )
  );

const getProviderRuntime = Effect.fnUntraced(function* (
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
    mode === "nexi" ? undefined : yield* makeMockPaymentProvider(() => true);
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
  const bypass = yield* Config.option(
    Config.Redacted("VERCEL_AUTOMATION_BYPASS_SECRET")
  );
  const appendBypass = (url: URL, setCookie = false) => {
    if (stage !== "preview" || Option.isNone(bypass)) return;
    url.searchParams.set(
      "x-vercel-protection-bypass",
      Redacted.value(bypass.value)
    );
    if (setCookie) url.searchParams.set("x-vercel-set-bypass-cookie", "true");
  };
  const paymentSession = makeStartPaymentSession(
    (provider) =>
      Effect.sync(() => {
        const url = new URL(
          provider === "nexi"
            ? "/api/webhooks/nexi"
            : "/api/webhooks/mock-payment",
          origin
        );
        if (provider === "nexi") appendBypass(url);
        return url.toString();
      }),
    (locale, orderId, provider, outcome, passReturnTarget) =>
      Effect.sync(() => {
        const url = new URL(
          `/${locale}/checkout/pay/return/${orderId}`,
          origin
        );
        if (outcome) url.searchParams.set("outcome", outcome);
        if (passReturnTarget)
          url.searchParams.set(passPaymentReturnTargetParam, passReturnTarget);
        if (provider === "nexi") appendBypass(url);
        return url.toString();
      })
  );
  const reservationStatusPath: Parameters<
    typeof makeCheckoutServiceLayer
  >[0]["reservationStatusPath"] = ({
    locale,
    orderId,
    outcome,
    setBypassCookie,
  }) => {
    const url = new URL(`/${locale}/reservation/status/${orderId}`, origin);
    if (outcome) url.searchParams.set("outcome", outcome);
    appendBypass(url, setBypassCookie);
    return `${url.pathname}${url.search}`;
  };
  return { paymentSession, reservationStatusPath };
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
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { providers, timeout } = yield* getProviderRuntime(input.provider);
      const urls = yield* getCheckoutUrls;
      const keys = Layer.unwrap(
        Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
          Effect.map((keyRing) =>
            SealedStateKeys.fromConfiguration(Redacted.value(keyRing))
          )
        )
      );
      const snapshot = AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(readAccountingSnapshotKeys)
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
            CustomerAccountSections.Default,
            Layer.succeed(CheckoutAnalytics, input.analytics),
            orderHandlers,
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
        Layer.provide(queueServices),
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
        Layer.provideMerge(keys),
        Layer.provide(checkoutAccountAuthentication),
        Layer.provide(ContainerDotypos)
      );
    })
  );
