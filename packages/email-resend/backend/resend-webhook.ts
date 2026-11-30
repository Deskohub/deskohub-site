import { Resend } from "resend";

export interface ResendWebhookVerification {
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly payload: string;
  readonly headers: {
    readonly id: string;
    readonly timestamp: string;
    readonly signature: string;
  };
}

/**
 * Verifies a Resend webhook's Svix signature and returns the parsed event.
 * Throws when the signature, timestamp, or payload is invalid.
 */
export const verifyResendWebhook = ({
  apiKey,
  webhookSecret,
  payload,
  headers,
}: ResendWebhookVerification): unknown =>
  new Resend(apiKey).webhooks.verify({ payload, headers, webhookSecret });
