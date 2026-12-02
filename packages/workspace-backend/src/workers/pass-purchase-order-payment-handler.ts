import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import { Data, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { CustomerAccountSections } from "../features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "../features/account/backend/customer-authentication.service";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../features/accounting/backend/invoice-email-delivery.service";
import { InvoiceEmailDeliveryRepository } from "../features/accounting/invoice-email-delivery.repository";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "../features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { makeEntryPackOrderPaymentHandler } from "../features/passes/backend/entry-pack-order-payment-handler";
import { passPaymentTerms } from "../features/passes/backend/pass-payment-terms";
import { makePassPurchaseFulfillment } from "../features/passes/backend/pass-purchase-fulfillment";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "../shared/backend/config/email.config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";

const database = WorkspaceDatabase.Default;
export const email = WorkspaceEmailLayer.pipe(
  Layer.provideMerge(WorkspaceServerAnalyticsLayer)
);
export const sections = CustomerAccountSections.ForProvidedAuthentication.pipe(
  Layer.provide(CustomerAuthentication.NoSession)
);

const invoiceEmailDependencies = Layer.merge(AccountingStorage.Live, email);
export const invoiceDeliveryLedger =
  InvoiceEmailDeliveryRepository.Default.pipe(Layer.provide(database));
export const cancellationNotices = invoiceCancellationNoticesLayer.pipe(
  Layer.provide(invoiceEmailDependencies)
);
export const invoiceDelivery = InvoiceEmailDeliveryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      invoiceEmailDependencies,
      invoiceDeliveryLedger,
      cancellationNotices
    )
  )
);
const passTerms = passPaymentTerms(
  CoworkUnlimitedAutoRenewalReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  )
);

const passFulfillmentDependencies = Layer.mergeAll(
  email,
  WorkspaceDotyposLayer,
  sections,
  AccountingStorage.LiveOverDatabase,
  invoiceDelivery,
  invoiceDeliveryLedger
);

class PassPurchaseFulfillmentError extends Data.TaggedError(
  "PassPurchaseFulfillmentError"
)<{ readonly cause: unknown }> {}

const passRecoveryCalendar = Layer.succeed(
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

export const makeWorkerPassPurchaseOrderPaymentHandler = Effect.gen(
  function* () {
    const db = yield* WorkspaceDatabase;
    const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
    return yield* makeEntryPackOrderPaymentHandler((orderId) =>
      Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
        fulfill(orderId)
      ).pipe(
        Effect.provide(passFulfillmentDependencies),
        Effect.provideService(WorkspaceDatabase, db),
        Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
        Effect.mapError((cause) => new PassPurchaseFulfillmentError({ cause }))
      )
    ).pipe(Effect.provide(Layer.merge(passTerms, passRecoveryCalendar)));
  }
);
