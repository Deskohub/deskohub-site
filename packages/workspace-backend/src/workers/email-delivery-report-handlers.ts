import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { customerAccessDeliveryReports } from "../features/checkout/backend/fulfillment/reservation-delivery-reports";
import { campaignDeliveryReports } from "../features/email-campaigns/backend/campaign-delivery-reports";
import { CampaignDeliveryStatusService } from "../features/email-campaigns/backend/campaign-delivery-status.service";
import type { HostFeatureFlagSources } from "../features/feature-flags/backend/host-feature-flag-sources";
import {
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
} from "../features/passes/backend/pass-confirmation-delivery";
import { restorationEmailDeliveryReports } from "../features/reservation/backend/restoration-email-delivery";
import {
  DeliveryReportError,
  type DeliveryReportHandler,
  DeliveryRequestError,
} from "../shared/backend/email/delivery-reports";

import { WorkerReservationFulfillmentLive } from "./reservation-fulfillment-live";

const over = <R, E, HR>(
  handler: DeliveryReportHandler<R>,
  dependencies: Layer.Layer<R, E, HR>
): DeliveryReportHandler<HR> => ({
  category: handler.category,
  receive: (report) =>
    handler.receive(report).pipe(
      Effect.provide(dependencies),
      Effect.mapError((cause) =>
        cause instanceof DeliveryRequestError ||
        cause instanceof DeliveryReportError
          ? cause
          : new DeliveryReportError({
              errorCode: "delivery_report_processing_failed",
              message: "Email delivery handler dependencies failed.",
              eventId: report.eventId,
              cause,
            })
      )
    ),
});

export const standaloneDeliveryReportHandlers: readonly DeliveryReportHandler<HostFeatureFlagSources>[] =
  [
    over(customerAccessDeliveryReports, WorkerReservationFulfillmentLive),
    over(
      campaignDeliveryReports,
      CampaignDeliveryStatusService.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      )
    ),
    over(entryPackConfirmationDeliveryReports, WorkspaceDatabase.Default),
    over(unlimitedConfirmationDeliveryReports, WorkspaceDatabase.Default),
    over(restorationEmailDeliveryReports, WorkspaceDatabase.Default),
  ];
