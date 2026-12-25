import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { queryPreviewLogMessages } from "../account/vercel-log-retrieval";
import type { WorkspaceE2EConfig } from "../config";
import {
  type PaymentStartRow,
  readLatestPaymentStart,
} from "../integrations/database";
import { pollUntil } from "../polling";

/**
 * What the app logged when Nexi refused to create an attempt's payment page.
 * The attempt itself stores no reason: the app keeps it `created`, because
 * Nexi may have created the order.
 */
const pageCreationFailure = 'message="Nexi hosted payment page request failed"';

/** Logs reach Vercel's history a few seconds after the request. */
const logDeliveryMs = 30_000;
const logPollIntervalMs = 3_000;

/**
 * What a log line proves about the attempt's page creation, if anything. Only
 * a 5xx without an error code is Nexi's own failure. A code can name something
 * wrong with the request, even in a 5xx, so that and a 4xx are refusals. The
 * app logs a `GW` or `PS` code only, so a 5xx with any other code still reads
 * as one without.
 */
export const classifyPageCreationFailure = (
  message: string,
  attemptId: string
) => {
  if (
    !message.includes(pageCreationFailure) ||
    !message.includes(`paymentAttemptId=${attemptId}`)
  )
    return undefined;
  const status = message.match(/\\*"statusCode\\*":([45])\d\d\b/)?.[1];
  if (!status) return undefined;
  return status === "5" && !/errorCode/i.test(message)
    ? ("nexi_payment_session_unavailable" as const)
    : ("nexi_payment_session_refused" as const);
};

/** Reads the app's log of an attempt until it says why it has no page. */
export const findPageCreationFailure = (
  access: NonNullable<WorkspaceE2EConfig["previewLogs"]>,
  {
    payment_attempt_created_at: createdAt,
    payment_attempt_id: attemptId,
  }: Pick<PaymentStartRow, "payment_attempt_created_at" | "payment_attempt_id">,
  waitMs = logDeliveryMs
) =>
  pollUntil(
    queryPreviewLogMessages(
      access,
      attemptId,
      // The database's clock may differ slightly from Vercel's.
      new Date(createdAt.epochMilliseconds - 60_000),
      waitMs
    ).pipe(
      Effect.map((messages) =>
        messages
          .map((message) => classifyPageCreationFailure(message, attemptId))
          .find((code) => code !== undefined)
      ),
      // An unreadable log proves nothing; the next read may.
      Effect.orElseSucceed(() => undefined)
    ),
    {
      intervalMs: logPollIntervalMs,
      label: "log of the refused payment page",
      timeoutMs: waitMs,
    }
  ).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Why the app opened no payment page for the order. Without a new Nexi attempt
 * that has no page, and the app's own log of Nexi's answer, the failure is the
 * app's.
 */
export const explainMissingPaymentPage = Effect.fnUntraced(function* (
  { previewLogs }: Pick<WorkspaceE2EConfig, "previewLogs">,
  orderId: string,
  findFailure: typeof findPageCreationFailure = findPageCreationFailure
) {
  const attempt = yield* readLatestPaymentStart(orderId).pipe(
    Effect.orElseSucceed(() => undefined)
  );
  const failure =
    previewLogs &&
    attempt?.provider === "nexi" &&
    attempt.payment_attempt_state === "created" &&
    attempt.security_token === null
      ? yield* findFailure(previewLogs, attempt).pipe(
          Effect.provide(FetchHttpClient.layer)
        )
      : undefined;
  return failure ?? ("checkout_payment_not_started" as const);
});
