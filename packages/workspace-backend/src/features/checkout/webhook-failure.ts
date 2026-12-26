import type {
  MockPaymentWebhookRefused,
  NexiWebhookRefused,
} from "@deskohub/workspace-rpc";
import { Predicate } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import type { WebhookFailure } from "./backend/payment/payment-webhook-processor";

type WebhookRefused = Pick<
  MockPaymentWebhookRefused | NexiWebhookRefused,
  "_tag" | "failure"
>;

/** What a refused notification says about itself on the wire. */
export const webhookFailure = <F extends WebhookFailure>(
  failure: F,
  {
    eventId,
    orderId,
  }: {
    readonly eventId?: string | undefined;
    readonly orderId?: string | undefined;
  }
) => ({
  failure,
  ...(eventId !== undefined && { eventId }),
  ...(orderId !== undefined && { orderId }),
});

/**
 * Answers a notification that wasn't processed. The webhook route logs every
 * refusal's code, so this logs only what the answer leaves out: the failure
 * behind it. An unreadable notification is the sender's fault.
 */
export const answerWebhookFailure = <E, Refused extends WebhookRefused>(
  refused: (error: E) => Refused
) =>
  answerFailure(
    refused,
    (error) =>
      refused(error).failure === "parse_failed" || isPlainRefusal(error)
  );

/** The webhook services' own errors carry a code; any other is unexpected. */
const isPlainRefusal = <E>(error: E) =>
  Predicate.hasProperty(error, "errorCode") &&
  !(Predicate.hasProperty(error, "cause") && error.cause !== undefined);
