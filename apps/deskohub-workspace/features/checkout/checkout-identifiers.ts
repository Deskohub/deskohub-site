import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";

export {
  type CheckoutAttemptKey,
  type CheckoutSessionKey,
  checkoutAttemptKeySchema,
  checkoutSessionKeySchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
  type StoredWebhookEventId,
  storedWebhookEventIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";

import { Schema } from "effect";

export {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";

const createCheckoutIdentifier = () =>
  globalThis.crypto?.randomUUID?.() ??
  `checkout-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const decodeCheckoutSessionId = Schema.decodeUnknownSync(
  checkoutSessionIdSchema
);
const decodeCheckoutAttemptId = Schema.decodeUnknownSync(
  checkoutAttemptIdSchema
);

export const createCheckoutSessionId = (): CheckoutSessionId =>
  decodeCheckoutSessionId(createCheckoutIdentifier());

export const createCheckoutAttemptId = (): CheckoutAttemptId =>
  decodeCheckoutAttemptId(createCheckoutIdentifier());

export const promoteCheckoutAttemptToSessionId = (
  attemptId: CheckoutAttemptId
): CheckoutSessionId => checkoutSessionIdSchema.make(attemptId);
