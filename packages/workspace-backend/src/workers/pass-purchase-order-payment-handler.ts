import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import { Data, Effect, Layer, Option } from "effect";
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
import { withHostFeatureFlagSources } from "../features/feature-flags/backend/host-feature-flag-sources";
import { publishedPaymentDocuments } from "../features/legal/published-payment-documents";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "../features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { makeEntryPackOrderPaymentHandler } from "../features/passes/backend/entry-pack-order-payment-handler";
import { makePassPurchaseFulfillment } from "../features/passes/backend/pass-purchase-fulfillment";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailOverDatabase } from "../shared/backend/config/email.config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";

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
export const passTerms = withHostFeatureFlagSources((flagSources) =>
  publishedPaymentDocuments(
    CoworkUnlimitedAutoRenewalReleaseGateForRun.pipe(Layer.provide(flagSources))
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

/** Deliver paid passes using this host's database and providers. The caller
 * supplies the documents and calendar used to admit the payment. */
export const makePassPurchaseOrderPaymentHandler = Effect.gen(function* () {
  const db = yield* WorkspaceDatabase;
  const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
  const dotypos = yield* Effect.serviceOption(DotyposService);
  return yield* makeEntryPackOrderPaymentHandler((orderId) => {
    const fulfillment = Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
      fulfill(orderId)
    );
    const configured = Option.isSome(dotypos)
      ? fulfillment.pipe(Effect.provideService(DotyposService, dotypos.value))
      : fulfillment;
    return configured.pipe(
      Effect.provide(passFulfillmentDependencies),
      Effect.provideService(WorkspaceDatabase, db),
      Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
      Effect.mapError((cause) => new PassPurchaseFulfillmentError({ cause }))
    );
  });
});

export const makeWorkerPassPurchaseOrderPaymentHandler =
  makePassPurchaseOrderPaymentHandler.pipe(
    Effect.provide(Layer.merge(passTerms, passRecoveryCalendar))
  );
