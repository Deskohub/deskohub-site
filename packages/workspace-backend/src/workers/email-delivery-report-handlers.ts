import type { WorkspaceDatabase } from "../db/database.service";
import { customerAccessDeliveryReports } from "../features/checkout/backend/fulfillment/reservation-delivery-reports";
import type { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { campaignDeliveryReports } from "../features/email-campaigns/backend/campaign-delivery-reports";
import type { CampaignDeliveryStatusService } from "../features/email-campaigns/backend/campaign-delivery-status.service";
import {
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
} from "../features/passes/backend/pass-confirmation-delivery";
import type { DeliveryReportHandler } from "../shared/backend/email/delivery-reports";

/** The handlers of every email kind whose delivery reports Workspace applies. */
export const workerDeliveryReportHandlers: readonly DeliveryReportHandler<
  ReservationFulfillment | CampaignDeliveryStatusService | WorkspaceDatabase
>[] = [
  customerAccessDeliveryReports,
  campaignDeliveryReports,
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
];
