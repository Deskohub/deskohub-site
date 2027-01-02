import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Duration, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { CustomerAccountLinkRepository } from "../features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "../features/account/backend/customer-authentication.service";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../features/accounting/backend/invoice-email-delivery.service";
import { InvoiceCancellationService } from "../features/accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../features/accounting/invoice-email-delivery.repository";
import { paidFulfillmentTopic } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { publishedPaymentDocuments } from "../features/legal/published-payment-documents";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "../features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { makeEntryPackOrderPaymentHandler } from "../features/passes/backend/entry-pack-order-payment-handler";
import { makePassPurchaseFulfillment } from "../features/passes/backend/pass-purchase-fulfillment";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailOverDatabase } from "../shared/backend/config/email.config";
import {
  requestPublishBudget,
  retryingQueuePublisher,
} from "../shared/backend/queue/collected-queue-publisher";
import { QueuePublisher } from "../shared/backend/queue/queue-publisher";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";
import { catchRecoverableCause } from "../shared/recoverable-cause";

const database = WorkspaceDatabase.Default;
const emailOverDatabase = WorkspaceEmailOverDatabase.pipe(
  Layer.provideMerge(WorkspaceServerAnalyticsLayer)
);
export const email = emailOverDatabase.pipe(Layer.provide(database));
const sectionsOverDatabase = CustomerAccountSections.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      CustomerAccountLinkRepository.Default,
      CustomerAuthentication.NoSession
    )
  )
);
export const sections = sectionsOverDatabase.pipe(
  Layer.provide(Layer.mergeAll(database, WorkspaceDatabaseAdvisoryLock.Default))
);

const invoiceEmailDependencies = Layer.merge(
  AccountingStorage.LiveOverDatabase,
  emailOverDatabase
);
export const invoiceDeliveryLedger =
  InvoiceEmailDeliveryRepository.Default.pipe(Layer.provide(database));
const cancellationNoticesOverDatabase = invoiceCancellationNoticesLayer.pipe(
  Layer.provide(invoiceEmailDependencies)
);
export const cancellationNotices = cancellationNoticesOverDatabase.pipe(
  Layer.provide(database)
);
const invoiceDeliveryOverDatabase = InvoiceEmailDeliveryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      invoiceEmailDependencies,
      InvoiceEmailDeliveryRepository.Default,
      cancellationNoticesOverDatabase
    )
  )
);
export const invoiceDelivery = invoiceDeliveryOverDatabase.pipe(
  Layer.provide(database)
);
export const passTerms = publishedPaymentDocuments(
  CoworkUnlimitedAutoRenewalReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  )
);

const passFulfillmentDependencies = Layer.mergeAll(
  emailOverDatabase,
  sectionsOverDatabase,
  AccountingStorage.LiveOverDatabase,
  InvoiceCancellationService.LiveOverDatabase,
  invoiceDeliveryOverDatabase,
  InvoiceEmailDeliveryRepository.Default
);

class PassPurchaseFulfillmentError extends Data.TaggedError(
  "PassPurchaseFulfillmentError"
)<{ readonly cause: unknown }> {}

export const passRecoveryCalendar = Layer.succeed(
  GoogleCalendarWorkspaceLimitationsService,
  {
    listLimitations: (query) =>
      Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
        calendar.listLimitations(query)
      ).pipe(
        Effect.provide(
          GoogleCalendarWorkspaceLimitationsService.Default.pipe(
            Layer.provide(
              Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
            )
          )
        ),
        Effect.mapError(
          (cause) =>
            new GoogleCalendarAPIError({ operation: "listLimitations", cause })
        )
      ),
  }
);

/**
 * Delivers one paid pass with this host's database, lock and providers: the
 * Unlimited days, the gift invitation, and the buyer's receipt and invoice.
 * Runs for the same order take turns, and a run that finds the order
 * delivered does nothing, so any process may run it again.
 */
const makePassPurchaseDelivery = Effect.gen(function* () {
  const db = yield* WorkspaceDatabase;
  const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
  const dotypos = yield* Effect.serviceOption(DotyposService);
  return Effect.fn("passPurchase.deliver")(
    function* (orderId: OrderId) {
      const fulfill = yield* makePassPurchaseFulfillment;
      yield* fulfill(orderId);
    },
    (delivery) =>
      (Option.isSome(dotypos)
        ? delivery.pipe(Effect.provideService(DotyposService, dotypos.value))
        : delivery
      ).pipe(
        Effect.provide(passFulfillmentDependencies),
        Effect.provideService(WorkspaceDatabase, db),
        Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
        Effect.mapError((cause) => new PassPurchaseFulfillmentError({ cause }))
      )
  );
});

/** Deliver paid passes using this host's database and providers. The caller
 * supplies the documents and calendar used to admit the payment. */
export const makePassPurchaseOrderPaymentHandler = Effect.flatMap(
  makePassPurchaseDelivery,
  makeEntryPackOrderPaymentHandler
);

/**
 * How long a customer's request queues and delivers a paid pass before it
 * leaves the rest to the queued task. Most deliveries finish within it, so the
 * page the customer returns to shows the pass and its gift invitation as done.
 * It stays below the 25 seconds after which a preview's website gives up.
 */
export const requestPassDeliveryBudget = Duration.seconds(20);

/**
 * Takes a pass payment in a customer's request. A paid order is queued first,
 * so its delivery survives this process, and then delivered here within
 * {@link requestPassDeliveryBudget}. The payment is already saved, so neither
 * step can fail the request: the queued task, and after it the scheduled pass
 * reconciliation, finish what this one leaves. `onPaid` hears of each order.
 */
export const makeRequestPassPurchaseOrderPaymentHandler = Effect.fn(
  "passPurchase.makeRequestOrderPaymentHandler"
)(function* (onPaid: (orderId: OrderId) => void) {
  const publisher = yield* QueuePublisher;
  const deliver = yield* makePassPurchaseDelivery;
  const enqueue = (orderId: OrderId) =>
    paidFulfillmentTopic
      // The topic takes any paid order; its consumer looks up the kind.
      .publish({ orderId: workspaceReservationIdSchema.make(orderId) })
      .pipe(
        Effect.provide(
          retryingQueuePublisher(publisher, { within: requestPublishBudget })
        ),
        // The publisher logs a message it could not queue.
        Effect.ignore
      );
  return yield* makeEntryPackOrderPaymentHandler((orderId) =>
    Effect.sync(() => onPaid(orderId)).pipe(
      Effect.andThen(enqueue(orderId)),
      Effect.andThen(deliver(orderId)),
      Effect.timeout(requestPassDeliveryBudget),
      catchRecoverableCause((cause) =>
        Effect.logWarning("Paid pass left for its queued delivery", {
          orderId,
          cause,
        })
      )
    )
  );
});

/** Delivers the paid pass a queued task names, in a worker process. */
export const deliverPassPurchaseInWorker = (orderId: OrderId) =>
  Effect.flatMap(makePassPurchaseDelivery, (deliver) => deliver(orderId)).pipe(
    Effect.provide(
      Layer.mergeAll(
        database,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceDotyposLayer
      )
    )
  );

export const makeWorkerPassPurchaseOrderPaymentHandler =
  makePassPurchaseOrderPaymentHandler.pipe(
    Effect.provide(Layer.merge(passTerms, passRecoveryCalendar))
  );
