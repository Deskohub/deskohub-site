import { Record } from "effect";
import {
  type WebhookDisposition,
  WebhookRefusal,
} from "../../../../shared/backend/webhook-disposition";
import type { PaymentProvider } from "./payment-provider";
import type {
  WebhookErrorCode,
  WebhookFailure,
} from "./payment-webhook-processor";

export const paymentWebhookDisposition = {
  inactive_provider: { kind: "declined", severity: "error" },
  parse_failed: {
    kind: "rejected",
    status: 400,
    severity: "error",
  },
  unknown_order: { kind: "declined", severity: "error" },
  // Every order kind settles on the backend, so only a kind added without a
  // handler refuses this; a provider retry is safe because nothing was written.
  unsupported_order_kind: { kind: "retry", severity: "error" },
  missing_security_token: { kind: "declined", severity: "error" },
  invalid_currency: { kind: "declined", severity: "error" },
  verification_failed: { kind: "retry", severity: "error" },
  verification_mismatch: { kind: "declined", severity: "error" },
  late_payment: { kind: "declined", severity: "fatal" },
  late_payment_recovery_failed: {
    kind: "retry",
    severity: "error",
  },
  refund_reconciliation_failed: {
    kind: "retry",
    severity: "error",
  },
  transition_failed: { kind: "retry", severity: "fatal" },
  fulfillment_failed: { kind: "retry", severity: "fatal" },
} satisfies Record<WebhookFailure, WebhookDisposition>;

/** A payment webhook delivery the backend refused, as its provider sees it. */
interface RefusedPaymentWebhook<P extends PaymentProvider> {
  readonly errorCode: WebhookErrorCode<P>;
  readonly eventId?: string | undefined;
  readonly orderId?: string | undefined;
  readonly cause?: unknown;
}

const refusal = <P extends PaymentProvider>(
  disposition: WebhookDisposition,
  { errorCode, eventId, orderId, cause }: RefusedPaymentWebhook<P>
) =>
  new WebhookRefusal({
    disposition,
    code: errorCode,
    details: { eventId, orderId },
    cause,
  });

/** A refused payment webhook's response, from the failure it was refused for. */
export const paymentWebhookRefusal = <P extends PaymentProvider>(
  refused: RefusedPaymentWebhook<P> & { readonly failure: WebhookFailure }
) => refusal(paymentWebhookDisposition[refused.failure], refused);

const toNexiWebhookCode = <Failure extends WebhookFailure>(failure: Failure) =>
  `nexi_webhook_${failure}` as const;

/** Each Nexi webhook error code's disposition, keyed by the full code. */
const nexiWebhookDispositions = Record.mapKeys(
  paymentWebhookDisposition,
  toNexiWebhookCode
);

export const nexiWebhookDisposition = (
  code: WebhookErrorCode<"nexi">
): (typeof paymentWebhookDisposition)[WebhookFailure] =>
  nexiWebhookDispositions[code];

/** A refused Nexi webhook's response, from its error code. */
export const nexiWebhookRefusal = (refused: RefusedPaymentWebhook<"nexi">) =>
  refusal(nexiWebhookDisposition(refused.errorCode), refused);
