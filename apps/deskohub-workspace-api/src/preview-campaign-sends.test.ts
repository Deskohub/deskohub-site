import { expect, test } from "bun:test";
import { CampaignSendQueueService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-send-queue.service";
import { campaignSendIdSchema } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { previewRoles } from "@deskohub/workspace-infrastructure/src/preview/preview-services";
import { Effect } from "effect";
import {
  manualPreviewDeployments,
  publishFromTemplate,
} from "./preview-service-templates.test-utils";

/** The confirmed send's first attempt and a later retry's attempt. */
const deliveryAttempts = [1, 2].map((deliveryAttempt) =>
  CampaignSendQueueService.use((queue) =>
    queue.enqueue({
      sendId: campaignSendIdSchema.make("synthetic-preview-campaign-send"),
      deliveryAttempt,
    })
  ).pipe(Effect.provide(CampaignSendQueueService.Default))
);

test.each(previewRoles)(
  "the manual preview %s template refuses every campaign delivery attempt before any Cloud Tasks request",
  async (role) => {
    for (const deployment of manualPreviewDeployments) {
      for (const attempt of deliveryAttempts) {
        const { requests, result } = await publishFromTemplate(
          role,
          deployment,
          attempt
        );
        expect({ result, requests }).toMatchObject({
          result: {
            _tag: "Failure",
            failure: {
              _tag: "CampaignSendQueueError",
              cause: {
                _tag: "QueueMessageSendError",
                topic: "workspace-email-campaign-send",
              },
            },
          },
          requests: [],
        });
      }
    }
  }
);
