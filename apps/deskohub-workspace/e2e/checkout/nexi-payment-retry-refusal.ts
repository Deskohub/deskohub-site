import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceE2EConfig } from "../config";
import { classifyNexiAnswer, findInPreviewLog } from "./nexi-answer-log";

/** The action behind "Try payment again". */
const paymentRetryOperation = "checkout.prepare-payment-retry";

/** The app's own endpoint for Nexi's notifications. */
const webhookOperation = "nexiWebhook";
const webhookOrderLookupFailure = 'message="Nexi order lookup failed"';

/** One request that the app answered with an error. */
export type FailedRequest = {
  readonly at: Temporal.Instant;
  /** The response's `x-vercel-id`, which ends with the request's log ID. */
  readonly vercelId: string | undefined;
};

/**
 * Whether a log line proves that the app refused to pay again because Nexi
 * couldn't say what became of the earlier payment.
 */
export const isNexiLookupOutage = (message: string) =>
  message.includes('message="Action failed"') &&
  message.split(" ").includes(`operation=${paymentRetryOperation}`) &&
  message.includes("PaymentRetryUnavailableError") &&
  message.includes("PaymentProviderError") &&
  classifyNexiAnswer(message) === "unavailable";

/**
 * Whether a log line proves that the app couldn't check a payment notification
 * because Nexi didn't answer for the payment.
 */
export const isNexiVerificationOutage = (message: string) =>
  message.includes(webhookOrderLookupFailure) &&
  message.includes(`operation=${webhookOperation} `) &&
  classifyNexiAnswer(message) === "unavailable";

// Whether the log line `ends` finds in exactly this request proves an outage.
const findOutage =
  (
    search: string,
    ends: (message: string) => boolean,
    isOutage: (message: string) => boolean
  ) =>
  (
    access: WorkspaceE2EConfig["previewLogs"],
    { at, vercelId }: FailedRequest,
    waitMs?: number
  ) => {
    const requestId = vercelId?.split("::").at(-1);
    if (!access || !requestId) return Effect.succeed(false);
    return findInPreviewLog(access, {
      prove: (line) =>
        line.requestId === requestId && ends(line.message)
          ? { outage: isOutage(line.message) }
          : undefined,
      search,
      since: at,
      waitMs,
    }).pipe(
      Effect.map((proof) => proof?.outage ?? false),
      Effect.provide(FetchHttpClient.layer)
    );
  };

/** Whether the app's log of exactly this request blames Nexi for its error. */
export const findNexiLookupOutage = findOutage(
  paymentRetryOperation,
  (message) => message.includes("Action failed"),
  isNexiLookupOutage
);

/** The same for the app's answer to a payment notification. */
export const findNexiVerificationOutage = findOutage(
  webhookOperation,
  (message) => message.includes(webhookOrderLookupFailure),
  isNexiVerificationOutage
);
