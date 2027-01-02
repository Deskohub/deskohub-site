import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { standaloneDeliveryReportHandlers } from "@deskohub/workspace-backend/workers/email-delivery-report-handlers";
import { Effect, Layer } from "effect";
import { campaignTestEmailCategory } from "@/features/email-campaigns/campaign-email-kind";
import {
  dispatchDeliveryReport,
  ingestDeliveryReport,
} from "./delivery-reports";
import {
  resendEmailEvent,
  restoreRealResendModule,
  signedResendWebhookRequest,
  syntheticWebhookSecret,
} from "./delivery-reports.test-utils";
import { postHogDeliveryReport } from "./posthog-delivery-report";
import { ResendWebhookConfig } from "./resend-webhook.config";

await restoreRealResendModule();

const webhookSecret = syntheticWebhookSecret();
const deploymentEnvironment = "preview";

const ignoredAsUnhandled = {
  status: "ignored",
  reason: "unhandled_email_kind",
} as const;

// A campaign test email carries only its category tag, whichever provider
// sent it, so its reports end as ignored and a tracked one settles.
describe("Workspace delivery-report handlers on a campaign test email", () => {
  test("ignore its Resend webhook report as an unhandled kind", async () => {
    const { request } = signedResendWebhookRequest({
      secret: webhookSecret,
      payload: resendEmailEvent({
        type: "email.delivered",
        emailId: "resend-test-email-id",
        tags: [{ name: "category", value: campaignTestEmailCategory }],
      }),
    });

    const outcome = await Effect.runPromise(
      ingestDeliveryReport(request, standaloneDeliveryReportHandlers).pipe(
        Effect.provide(
          Layer.merge(
            StandaloneHostFeatureFlagSources,
            Layer.succeed(ResendWebhookConfig, {
              apiKey: "re_test",
              deploymentEnvironment,
              webhookSecret,
            })
          )
        )
      )
    );

    expect(outcome).toEqual(ignoredAsUnhandled);
  });

  test.each(["delivered", "failed", "bounced", "complained"] as const)(
    "ignore PostHog's polled %s status as an unhandled kind",
    async (status) => {
      const report = postHogDeliveryReport({
        messageId: EmailDeliveryIdSchema.make(crypto.randomUUID()),
        status,
        statusAt: null,
        tags: { category: campaignTestEmailCategory },
        polledAt: Temporal.Instant.from("2026-11-10T12:00:00Z"),
        deploymentEnvironment,
      });

      const outcome = await Effect.runPromise(
        dispatchDeliveryReport(report, standaloneDeliveryReportHandlers).pipe(
          Effect.provide(StandaloneHostFeatureFlagSources)
        )
      );

      expect(outcome).toEqual(ignoredAsUnhandled);
    }
  );
});
