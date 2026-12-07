import { Effect, Layer } from "effect";
import { AutomationPlanner } from "@/features/email-campaigns/automation/backend/automation-planner.service";
import { deliveryCustomerValueSourceLive } from "@/features/emails/values/customer/customer-value-source.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceCron } from "@/shared/backend/service-route";

export const maxDuration = 300;

/**
 * The automation engine tick plans units and makes no Dotypos call.
 */
export const GET = defineWorkspaceCron({
  operation: "emailAutomationPlannerCron",
  failureMessage: "Email automation planning failed",
  run: () =>
    Effect.flatMap(AutomationPlanner, (planner) => planner.plan).pipe(
      Effect.provide(
        AutomationPlanner.Live.pipe(
          Layer.provide(deliveryCustomerValueSourceLive),
          Layer.provide(SharedAvailabilityInventoryLive),
          Layer.provide(VercelQueuePublisher)
        )
      )
    ),
});
