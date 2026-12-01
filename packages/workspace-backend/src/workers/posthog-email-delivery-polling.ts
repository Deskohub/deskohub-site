import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { customerAccessDeliveryReports } from "../features/checkout/backend/fulfillment/reservation-delivery-reports";
import type { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { campaignDeliveryReports } from "../features/email-campaigns/backend/campaign-delivery-reports";
import { CampaignDeliveryStatusService } from "../features/email-campaigns/backend/campaign-delivery-status.service";
import {
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
} from "../features/passes/backend/pass-confirmation-delivery";
import {
  type DeliveryReportHandler,
  dispatchDeliveryReport,
} from "../shared/backend/email/delivery-reports";
import { postHogDeliveryReport } from "../shared/backend/email/posthog-delivery-report";
import { PostHogEmailDeliveryRepository } from "../shared/backend/email/posthog-email-deliveries.repository";
import {
  type PostHogEmailDeliveryPollSummary,
  type PostHogEmailDeliveryPollTrigger,
  pollPostHogEmailDeliveries,
} from "../shared/backend/email/posthog-email-delivery-poll";
import { PostHogEmailStatusReader } from "../shared/backend/email/posthog-email-status-reader";
import { deploymentStageConfig } from "../shared/deployment/deployment-stage.config";
import { WorkerReservationFulfillmentLive } from "./reservation-fulfillment-live";

/** The handlers of every email kind whose delivery reports Workspace applies. */
const deliveryReportHandlers: readonly DeliveryReportHandler<
  ReservationFulfillment | CampaignDeliveryStatusService | WorkspaceDatabase
>[] = [
  customerAccessDeliveryReports,
  campaignDeliveryReports,
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
];

/**
 * Reads PostHog's status of pending PostHog email deliveries and reports
 * final statuses to the delivery-report handlers.
 */
export class WorkerPostHogEmailDeliveryPolling extends Context.Service<
  WorkerPostHogEmailDeliveryPolling,
  {
    readonly poll: (
      trigger: PostHogEmailDeliveryPollTrigger
    ) => Effect.Effect<
      PostHogEmailDeliveryPollSummary,
      EffectDrizzleQueryError
    >;
  }
>()("@deskohub/workspace/WorkerPostHogEmailDeliveryPolling") {
  /**
   * Polls with PostHog's status reader and the worker's database, reporting
   * as this deployment's stage. Every config, PostHog's included, is read
   * when the layer is built, so build it per run.
   */
  static Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const deploymentEnvironment = yield* deploymentStageConfig;
      const reader = yield* PostHogEmailStatusReader;
      const repository = yield* PostHogEmailDeliveryRepository;
      const handlerContext = yield* Effect.context<
        | WorkspaceDatabase
        | CampaignDeliveryStatusService
        | ReservationFulfillment
      >();
      return {
        poll: (trigger: PostHogEmailDeliveryPollTrigger) =>
          pollPostHogEmailDeliveries({
            trigger,
            read: reader.read,
            report: (delivery) =>
              dispatchDeliveryReport(
                postHogDeliveryReport({ ...delivery, deploymentEnvironment }),
                deliveryReportHandlers
              ).pipe(Effect.provideContext(handlerContext)),
          }).pipe(
            Effect.provideService(PostHogEmailDeliveryRepository, repository)
          ),
      };
    })
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        PostHogEmailDeliveryRepository.Default,
        CampaignDeliveryStatusService.Default,
        WorkerReservationFulfillmentLive,
        PostHogEmailStatusReader.Live
      )
    ),
    Layer.provideMerge(WorkspaceDatabase.Default)
  );
}
