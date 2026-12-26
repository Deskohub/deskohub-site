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
  sendUnlimitedAutoRenewalCancellationEmail,
  unlimitedAutoRenewalCancellationEmailKind,
} from "./unlimited-auto-renewal-cancellation-email";

const orderId = orderIdSchema.make("11111111-1111-4111-8111-111111111111");
const paymentAttemptId = paymentAttemptIdSchema.make(
  "22222222-2222-4222-8222-222222222222"
);
const cancelledAt = Temporal.Instant.from("2026-12-20T22:45:00Z");
const lastPaidDay = plainDateStringSchema.make("2026-12-30");

describe("sendUnlimitedAutoRenewalCancellationEmail", () => {
  test("sends a transactional confirmation email with idempotency key and Prague timestamp", async () => {
    const sent: EmailMessage[] = [];
    const recipientEmail = testEmailAddress("customer");
    const emailLayer = Layer.mergeAll(
      // The container has no VERCEL_ENV.
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ WORKSPACE_DEPLOYMENT_STAGE: "production" })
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
            timestamp: new Date("2026-12-20T22:45:01Z"),
          });
        },
        sendBatch: () => Effect.die("unused"),
      })
    );

    const result = await Effect.runPromise(
      sendUnlimitedAutoRenewalCancellationEmail({
        orderId,
        paymentAttemptId,
        recipient: { email: recipientEmail, name: "Ada Lovelace" },
        locale: "en-US",
        cancelledAt,
        lastPaidDay,
        chargeUnderWay: false,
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
      `unlimited-auto-renewal-cancellation:${orderId}:${paymentAttemptId}`
    );
    expect(message?.tags).toEqual([
      unlimitedAutoRenewalCancellationEmailKind.category,
    ]);
    expect(message?.metadata).toMatchObject({
      orderId,
      paymentAttemptId,
      deploymentEnvironment: "production",
    });
    expect(message?.sensitiveContent).toBe(true);
    expect(message?.html).toContain(orderId);
    expect(message?.html).toContain("Prague time");
    expect(message?.text).toContain(orderId);
  });
});
