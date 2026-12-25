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
  sendUnlimitedRenewalFailureEmail,
  unlimitedRenewalFailureEmailIdempotencyKey,
  unlimitedRenewalFailureEmailKind,
} from "./unlimited-renewal-failure-email";

const orderId = orderIdSchema.make("11111111-1111-4111-8111-111111111111");
const paymentAttemptId = paymentAttemptIdSchema.make(
  "22222222-2222-4222-8222-222222222222"
);
const renewalOn = plainDateStringSchema.make("2027-03-31");
const checkoutUrl = "https://workspace.example/en-US/passes/unlimited";

describe("sendUnlimitedRenewalFailureEmail", () => {
  test.each([
    [
      "en-US",
      "We won't retry the charge automatically",
      "Start new checkout",
      "CZK",
    ],
    [
      "cs-CZ",
      "Platbu nebudeme automaticky opakovat",
      "Zahájit nový nákup",
      "Kč",
    ],
  ] as const)(
    "sends the %s renewal failure and new checkout",
    async (locale, expectedNoRetry, expectedCheckout, expectedCurrency) => {
      const sent: EmailMessage[] = [];
      const recipientEmail = testEmailAddress("renewal-failure");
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
              timestamp: new Date("2027-03-31T00:15:00Z"),
            });
          },
          sendBatch: () => Effect.die("unused"),
        })
      );

      const result = await Effect.runPromise(
        sendUnlimitedRenewalFailureEmail({
          orderId,
          paymentAttemptId,
          renewalOn,
          amount: { value: 599000, exponent: 2, currency: "CZK" },
          recipient: { email: recipientEmail, name: "Ada Lovelace" },
          locale,
          checkoutUrl,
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
        unlimitedRenewalFailureEmailIdempotencyKey(orderId)
      );
      expect(message?.tags).toEqual([
        unlimitedRenewalFailureEmailKind.category,
      ]);
      expect(message?.metadata).toMatchObject({
        orderId,
        paymentAttemptId,
        renewalOn,
        deploymentEnvironment: "production",
      });
      expect(message?.sensitiveContent).toBe(true);
      expect(message?.text).toContain(expectedNoRetry);
      expect(message?.text).toContain("31");
      expect(message?.html).toContain(expectedCurrency);
      expect(message?.html).toContain(expectedCheckout);
      expect(message?.html).toContain(checkoutUrl);
    }
  );
});
