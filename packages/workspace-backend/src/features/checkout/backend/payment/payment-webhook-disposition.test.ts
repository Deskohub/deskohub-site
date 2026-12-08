import { expect, test } from "bun:test";
import { Effect, Record } from "effect";
import { reportWebhookRefusal } from "../../../../shared/backend/webhook-disposition";
import {
  nexiWebhookDisposition,
  nexiWebhookRefusal,
  paymentWebhookRefusal,
} from "./payment-webhook-disposition";
import type { WebhookErrorCode } from "./payment-webhook-processor";

const pinned = {
  nexi_webhook_inactive_provider: [202, "error"],
  nexi_webhook_parse_failed: [400, "error"],
  nexi_webhook_unknown_order: [202, "error"],
  nexi_webhook_unsupported_order_kind: [500, "error"],
  nexi_webhook_missing_security_token: [202, "error"],
  nexi_webhook_invalid_currency: [202, "error"],
  nexi_webhook_verification_failed: [500, "error"],
  // A token mismatch is declined so Nexi stops retrying it.
  nexi_webhook_verification_mismatch: [202, "error"],
  nexi_webhook_late_payment: [202, "fatal"],
  nexi_webhook_late_payment_recovery_failed: [500, "error"],
  nexi_webhook_refund_reconciliation_failed: [500, "error"],
  nexi_webhook_transition_failed: [500, "fatal"],
  nexi_webhook_fulfillment_failed: [500, "fatal"],
} as const satisfies Record<
  WebhookErrorCode<"nexi">,
  readonly [number, "error" | "fatal"]
>;

test.each(Record.toEntries(pinned))(
  "answers %s with its pinned status and severity",
  async (errorCode, [status, severity]) => {
    const response = await Effect.runPromise(
      reportWebhookRefusal(nexiWebhookRefusal({ errorCode }))
    );

    expect(response.status).toBe(status);
    expect(response.body.code).toBe(errorCode);
    expect(nexiWebhookDisposition(errorCode).severity).toBe(severity);
  }
);

test("answers a refused failure with its provider's code and the failure's disposition", async () => {
  const refusal = paymentWebhookRefusal({
    errorCode: "mock_webhook_inactive_provider",
    failure: "inactive_provider",
    eventId: "synthetic-event",
    orderId: "synthetic-order",
  });

  expect(refusal.disposition).toEqual({ kind: "declined", severity: "error" });
  expect(refusal.details).toEqual({
    eventId: "synthetic-event",
    orderId: "synthetic-order",
  });
  expect((await Effect.runPromise(reportWebhookRefusal(refusal))).status).toBe(
    202
  );
});
