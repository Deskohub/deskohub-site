import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceE2EConfig } from "../config";
import { classifyNexiAnswer, findInPreviewLog } from "./nexi-answer-log";

/** The action behind "Try payment again". */
const paymentRetryOperation = "checkout.prepare-payment-retry";

/** One request of the browser that the app answered with an error. */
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
  message.includes(`operation=${paymentRetryOperation}`) &&
  message.includes("PaymentRetryUnavailableError") &&
  message.includes("PaymentProviderError") &&
  classifyNexiAnswer(message) === "unavailable";

/** Whether the app's log of exactly this request blames Nexi for its error. */
export const findNexiLookupOutage = (
  access: WorkspaceE2EConfig["previewLogs"],
  { at, vercelId }: FailedRequest,
  waitMs?: number
) => {
  const requestId = vercelId?.split("::").at(-1);
  if (!access || !requestId) return Effect.succeed(false);
  return findInPreviewLog(access, {
    prove: (line) =>
      line.requestId === requestId && line.message.includes("Action failed")
        ? { outage: isNexiLookupOutage(line.message) }
        : undefined,
    search: paymentRetryOperation,
    since: at,
    waitMs,
  }).pipe(
    Effect.map((proof) => proof?.outage ?? false),
    Effect.provide(FetchHttpClient.layer)
  );
};
