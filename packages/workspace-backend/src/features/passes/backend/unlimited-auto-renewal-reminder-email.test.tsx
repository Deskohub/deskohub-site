import { describe, expect, test } from "bun:test";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceTag,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Effect, Layer } from "effect";
import { workspaceDefaultFromAddress } from "../../../shared/backend/config/email.config";
import {
  sendUnlimitedAutoRenewalReminderEmail,
  unlimitedAutoRenewalReminderEmailKind,
  unlimitedAutoRenewalReminderIdempotencyKey,
} from "./unlimited-auto-renewal-reminder-email";

const orderId = orderIdSchema.make("11111111-1111-4111-8111-111111111111");
const paymentAttemptId = paymentAttemptIdSchema.make(
  "22222222-2222-4222-8222-222222222222"
);
const renewalOn = plainDateStringSchema.make("2027-03-31");

describe("sendUnlimitedAutoRenewalReminderEmail", () => {
  test.each([
    [
      "cs-CZ",
      "Za sedm dní plánujeme",
      "Zrušte před 00:00 pražského času",
      "5 990 Kč",
    ],
    [
      "en-US",
      "In seven days, we plan to charge",
      "Cancel before 00:00 Prague time",
      "CZK 5,990",
    ],
  ] as const)(
    "sends the %s transactional renewal details",
    async (locale, expectedBody, expectedDeadline, expectedAmount) => {
      const sent: EmailMessage[] = [];
      const recipientEmail = testEmailAddress("customer");
      const emailLayer = Layer.mergeAll(
        // The container has no VERCEL_ENV.
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            WORKSPACE_DEPLOYMENT_STAGE: "production",
          })
        ),
        Layer.succeed(EmailConfigTag, {
          defaultFrom: {
            email: workspaceDefaultFromAddress,
            name: "Deskohub Workspace",
          },
          apiKey: undefined,
        }),
        Layer.succeed(EmailServiceTag, {
          send: (message) => {
            sent.push(message);
            return Effect.succeed({
              status: "sent" as const,
              id: EmailDeliveryIdSchema.make("console-test-id"),
              provider: "console" as const,
              timestamp: new Date("2027-03-24T00:15:00Z"),
            });
          },
          sendBatch: () => Effect.die("unused"),
        })
      );

      const result = await Effect.runPromise(
        sendUnlimitedAutoRenewalReminderEmail({
          orderId,
          paymentAttemptId,
          renewalOn,
          amount: { value: 599000, exponent: 2, currency: "CZK" },
          recipient: { email: recipientEmail, name: "Ada Lovelace" },
          locale,
          managementUrl: `https://workspace.example/${locale}/account/passes`,
        }).pipe(Effect.provide(emailLayer))
      );

      expect(result.status).toBe("sent");
      expect(sent).toHaveLength(1);
      const [message] = sent;
      expect(message?.from).toEqual({
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      });
      expect(message?.to).toEqual({
        email: recipientEmail,
        name: "Ada Lovelace",
      });
      expect(message?.idempotencyKey).toBe(
        unlimitedAutoRenewalReminderIdempotencyKey(paymentAttemptId, renewalOn)
      );
      expect(message?.tags).toEqual([
        unlimitedAutoRenewalReminderEmailKind.category,
      ]);
      expect(message?.metadata).toMatchObject({
        orderId,
        paymentAttemptId,
        renewalOn: renewalOn.toString(),
        deploymentEnvironment: "production",
      });
      expect(message?.sensitiveContent).toBe(true);
      const text = message?.text?.replaceAll("\u00a0", " ");
      expect(text).toContain(expectedBody);
      expect(text).toContain("31");
      expect(text).toContain("29");
      expect(text).toContain(expectedDeadline);
      expect(text).toContain(expectedAmount);
      expect(message?.html).toContain(
        `https://workspace.example/${locale}/account/passes`
      );
    }
  );
});
