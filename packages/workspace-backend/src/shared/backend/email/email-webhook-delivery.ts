import type {
  EmailWebhookRefused,
  ResendWebhookRequest,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { WebhookRefusal } from "../webhook-disposition";

/** An email provider that reports delivery changes over a signed webhook. */
export type EmailWebhookProvider = "resend" | "posthog";

/** Resend signs with Svix headers; PostHog with Standard Webhooks headers. */
const signatureHeaderPrefix = {
  resend: "svix",
  posthog: "webhook",
} satisfies Record<EmailWebhookProvider, string>;

/**
 * The parts of an email webhook delivery its signature covers: the exact body
 * text, `null` when it could not be read, and the provider's signature
 * headers, `null` when absent. The receivers refuse what is missing.
 */
export const readEmailWebhookDelivery = Effect.fnUntraced(function* (
  request: Request,
  provider: EmailWebhookProvider
) {
  const prefix = signatureHeaderPrefix[provider];
  const body = yield* Effect.tryPromise(() => request.text()).pipe(
    Effect.orElseSucceed(() => null)
  );
  return {
    body,
    id: request.headers.get(`${prefix}-id`),
    timestamp: request.headers.get(`${prefix}-timestamp`),
    signature: request.headers.get(`${prefix}-signature`),
  } satisfies typeof ResendWebhookRequest.Type;
});

/**
 * The response to an email webhook delivery the backend refused: a 500 asks
 * the provider to deliver it again; a 400 or 401 rejects it. A `logsOnly`
 * code stays out of the response.
 */
export const emailWebhookRefusal = ({
  status,
  code,
  logsOnly,
}: EmailWebhookRefused) =>
  new WebhookRefusal({
    disposition:
      status === 500
        ? { kind: "retry", severity: "error" }
        : { kind: "rejected", status, severity: "error" },
    code,
    publicMessage:
      code === "posthog_webhook_processing_failed"
        ? "PostHog webhook processing failed"
        : undefined,
    codeVisibility: logsOnly ? "logs-only" : undefined,
  });
