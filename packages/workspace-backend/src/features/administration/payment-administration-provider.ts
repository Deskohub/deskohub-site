import { Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import { WorkerPaymentProviders } from "../../workers/payment-provider";
import { PaymentRefundService } from "../checkout/backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "../checkout/backend/repositories/payment-refund.repository";
import { PaymentAdministrationService } from "./payment-administration.service";

/** An installed preview shows local orders without reading Nexi settings or contacting Nexi. */
export const withPreviewLocalPaymentAdministration = <E, R>(
  ordinary: Layer.Layer<PaymentAdministrationService, E, R>
) =>
  Layer.unwrap(
    Effect.map(
      Effect.context<never>(),
      (
        services
      ): Layer.Layer<PaymentAdministrationService, E, R | WorkspaceDatabase> =>
        previewHostConfiguration(services) !== undefined
          ? PaymentAdministrationService.LocalOnly
          : ordinary
    )
  );

/** The administrator's refund check uses the deployment that owns the payment attempt. */
export const HostedPaymentRefunds = PaymentRefundService.Default.pipe(
  Layer.provide(
    Layer.merge(PaymentRefundRepository.Default, WorkerPaymentProviders)
  )
);
