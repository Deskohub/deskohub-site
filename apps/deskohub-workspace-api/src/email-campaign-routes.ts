import { AutomationPlanner } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-planner.service";
import type { AutomationUnitProcessor } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
import { automationUnitTopic } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-queue.service";
import { processAutomationUnitMessage } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-queue-consumer";
import type { CampaignDeliveryService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-delivery.service";
import { campaignSendTopic } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-send-queue.service";
import { processCampaignSendMessage } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-send-queue-consumer";
import {
  AutomationPlannerWorkerLive,
  AutomationUnitProcessorWorkerLive,
  CampaignDeliveryWorkerLive,
} from "@deskohub/workspace-backend/workers/email-campaign-workers";
import { Effect, type Layer } from "effect";
import { schedulerCronRoute, tasksQueueRoute } from "./worker-routes";

/**
 * The automation engine tick, invoked by the `workspace-email-automations`
 * Cloud Scheduler job: plans due automation units and enqueues them on Cloud
 * Tasks. The planner layer, and with it every provider config, is built per
 * run.
 */
export const emailAutomationsRoute = (
  plan: Effect.Effect<unknown, unknown> = Effect.flatMap(
    AutomationPlanner,
    (planner) => planner.plan
  ).pipe(Effect.provide(AutomationPlannerWorkerLive))
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/email-automations",
    failureMessage: "Email automation planning failed",
    input: () => ({ trigger: "schedule" as const }),
    run: () => plan,
  });

/**
 * The tasks worker's automation unit handler: it processes the unit the task
 * names, building the processor's layer per delivery.
 */
export const emailAutomationUnitRoute = (
  preview: boolean,
  processor: Layer.Layer<
    AutomationUnitProcessor,
    unknown
  > = AutomationUnitProcessorWorkerLive
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/email-automation-unit",
    topic: automationUnitTopic.topic,
    consume: automationUnitTopic.consume((message) =>
      processAutomationUnitMessage(message).pipe(Effect.provide(processor))
    ),
    preview,
  });

/**
 * The tasks worker's campaign send handler: it delivers the attempt the task
 * names, building campaign delivery's layer per delivery.
 */
export const emailCampaignSendRoute = (
  preview: boolean,
  delivery: Layer.Layer<
    CampaignDeliveryService,
    unknown
  > = CampaignDeliveryWorkerLive
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/email-campaign-send",
    topic: campaignSendTopic.topic,
    consume: campaignSendTopic.consume((attempt) =>
      processCampaignSendMessage(attempt).pipe(Effect.provide(delivery))
    ),
    preview,
  });
