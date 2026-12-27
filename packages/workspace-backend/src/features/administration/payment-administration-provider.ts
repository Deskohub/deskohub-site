import { Effect, Layer, Option } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { PreviewExternalProviders } from "../../shared/preview-external-providers";
import { PaymentAdministrationService } from "./payment-administration.service";

/** An installed preview shows local orders without reading Nexi settings or contacting Nexi. */
export const withPreviewLocalPaymentAdministration = <E, R>(
  ordinary: Layer.Layer<PaymentAdministrationService, E, R>
) =>
  Layer.unwrap(
    Effect.map(
      Effect.serviceOption(PreviewExternalProviders),
      (
        preview
      ): Layer.Layer<PaymentAdministrationService, E, R | WorkspaceDatabase> =>
        Option.isSome(preview)
          ? PaymentAdministrationService.LocalOnly
          : ordinary
    )
  );
