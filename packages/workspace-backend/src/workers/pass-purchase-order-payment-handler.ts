import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { eq } from "drizzle-orm";
import { Data, Duration, Effect, Layer, Option, Schedule } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { orders, passPurchases } from "../db/schema";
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
import { requestQueuePublisher } from "../shared/backend/queue/collected-queue-publisher";
import { QueuePublisher } from "../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../shared/cache-invalidation";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";
import { catchRecoverableCause } from "../shared/recoverable-cause";
import { requestTimeLeft, waitWithinRequest } from "../shared/request-time";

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

/** How often a request looks whether the worker has delivered its pass. */
const deliveryReads = Schedule.min([
  Schedule.exponential("250 millis", 1.5),
  Schedule.spaced("1 second"),
]);

/**
 * Waits until the worker has delivered a paid pass, or the request's time is
 * up. It only reads, so the worker stays the one that delivers, and the
 * request holds no lock. The worker records the buyer's receipt after the
 * Unlimited days and the gift invitation, so once the order has left
 * `not_started` the page shows them as done. An order that ended otherwise,
 * such as one that is refunded, has nothing left to wait for either.
 */
const waitForDelivery = Effect.fn("passPurchase.waitForDelivery")(function* (
  db: WorkspaceDatabase["Service"]["db"],
  orderId: OrderId
) {
  const readPass = db
    .select({
      product: passPurchases.product,
      paymentState: orders.paymentState,
      fulfillmentState: orders.fulfillmentState,
    })
    .from(orders)
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .where(eq(orders.id, orderId))
    .pipe(
      Effect.map(([pass]) => ({
        product: pass?.product,
        isWaiting:
          pass?.paymentState === "paid" &&
          pass.fulfillmentState === "not_started",
      }))
    );
  const pass = yield* waitWithinRequest(
    Effect.zip(readPass, requestTimeLeft).pipe(
      // The reads end with the request's time, also once nobody waits.
      Effect.repeat({
        schedule: deliveryReads,
        until: ([{ isWaiting }, left]) => !isWaiting || Duration.isZero(left),
      }),
      Effect.map(([last]) => last)
    )
  );
  if (Option.isSome(pass) && !pass.value.isWaiting) {
    // The worker expires what it changed through a queue of its own. The page
    // this answer leads to must already read the confirmed Unlimited days.
    const cache = yield* Effect.serviceOption(CacheInvalidation);
    if (pass.value.product === "unlimited" && Option.isSome(cache))
      yield* cache.value.invalidate([
        workspaceCacheTag(workspaceCacheTags.reservationRecords),
      ]);
    return;
  }
  yield* Effect.logInfo("Paid pass left for its queued delivery", { orderId });
});

/**
 * Takes a pass payment in a customer's request. The request queues the
 * delivery and then waits for the worker, so the page the customer returns to
 * normally shows the pass and its gift invitation as done. The payment is
 * already saved, so nothing here fails the request or outlasts its time. When
 * the queue takes no message, the request answers without waiting and the
 * scheduled pass reconciliation delivers. `onPaid` hears of each order.
 */
export const makeRequestPassPurchaseOrderPaymentHandler = Effect.fn(
  "passPurchase.makeRequestOrderPaymentHandler"
)(function* (onPaid: (orderId: OrderId) => void) {
  const { db } = yield* WorkspaceDatabase;
  const publisher = requestQueuePublisher(yield* QueuePublisher);
  return yield* makeEntryPackOrderPaymentHandler((orderId) =>
    Effect.sync(() => onPaid(orderId)).pipe(
      Effect.andThen(
        paidFulfillmentTopic
          // The topic takes any paid order; its consumer looks up the kind.
          .publish({ orderId: workspaceReservationIdSchema.make(orderId) })
          .pipe(Effect.provide(publisher))
      ),
      Effect.andThen(waitForDelivery(db, orderId)),
      catchRecoverableCause((cause) =>
        Effect.logWarning("Paid pass left for the scheduled reconciliation", {
          orderId,
          cause,
        })
      )
    )
  );
});

/**
 * The same on an installed preview, which queues no deliveries: it delivers
 * in the request. An answer that runs out of time leaves the delivery
 * running. Its host may then pause it, with the order's lock, until the next
 * request; that holds up synthetic orders only.
 */
export const makeInstalledPassPurchaseOrderPaymentHandler = Effect.flatMap(
  makePassPurchaseDelivery,
  (deliver) =>
    makeEntryPackOrderPaymentHandler((orderId) =>
      waitWithinRequest(deliver(orderId)).pipe(
        Effect.tap((delivered) =>
          Option.isNone(delivered)
            ? Effect.logWarning("Paid pass is still being delivered", {
                orderId,
              })
            : Effect.void
        ),
        Effect.asVoid
      )
    )
);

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

export const makeWorkerPassPurchaseOrderPaymentHandler = Effect.flatMap(
  makePassPurchaseDelivery,
  makeEntryPackOrderPaymentHandler
).pipe(Effect.provide(Layer.merge(passTerms, passRecoveryCalendar)));
