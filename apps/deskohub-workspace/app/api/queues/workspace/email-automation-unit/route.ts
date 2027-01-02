import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import { Effect, Layer } from "effect";
import { AutomationUnitProcessor } from "@/features/email-campaigns/automation/backend/automation-unit-processor.service";
import { automationUnitTopic } from "@/features/email-campaigns/automation/backend/automation-unit-queue.service";
import { processAutomationUnitMessage } from "@/features/email-campaigns/automation/backend/automation-unit-queue-consumer";
import { deliveryCustomerValueSourceLive } from "@/features/emails/values/customer/customer-value-source.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { defineQueueRoute } from "@/shared/backend/queue/queue-route";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";

export const maxDuration = 300;

export const POST = defineQueueRoute(
  "emailAutomationUnitQueue",
  automationUnitTopic.topic,
  automationUnitTopic.consume((message) =>
    processAutomationUnitMessage(message).pipe(
      Effect.provide(
        AutomationUnitProcessor.Live.pipe(
          Layer.provide(deliveryCustomerValueSourceLive),
          Layer.provide(SharedAvailabilityInventoryLive),
          Layer.provide(VercelQueuePublisher),
          // An unattended run reads the process's own live definitions.
          Layer.provide(StandaloneHostFeatureFlagSources)
        )
      )
    )
  )
);
