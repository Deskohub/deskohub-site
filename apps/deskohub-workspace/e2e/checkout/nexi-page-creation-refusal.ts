import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceE2EConfig } from "../config";
import {
  type PaymentStartRow,
  readLatestPaymentStart,
} from "../integrations/database";
import { classifyNexiAnswer, findInPreviewLog } from "./nexi-answer-log";

/**
 * What the app logged when Nexi refused to create an attempt's payment page.
 * The attempt itself stores no reason: the app keeps it `created`, because
 * Nexi may have created the order.
 */
const pageCreationFailure = 'message="Nexi hosted payment page request failed"';

/** What a log line proves about the attempt's page creation, if anything. */
export const classifyPageCreationFailure = (
  message: string,
  attemptId: string
) => {
  if (
    !message.includes(pageCreationFailure) ||
    !message.includes(`paymentAttemptId=${attemptId}`)
  )
    return undefined;
  const answer = classifyNexiAnswer(message);
  return answer && (`nexi_payment_session_${answer}` as const);
};

/** Reads the app's log of an attempt until it says why it has no page. */
export const findPageCreationFailure = (
  access: NonNullable<WorkspaceE2EConfig["previewLogs"]>,
  {
    payment_attempt_created_at: since,
    payment_attempt_id: attemptId,
  }: Pick<PaymentStartRow, "payment_attempt_created_at" | "payment_attempt_id">,
  waitMs?: number
) =>
  findInPreviewLog(access, {
    prove: ({ message }) => classifyPageCreationFailure(message, attemptId),
    search: attemptId,
    since,
    waitMs,
  });

/**
 * Why the app opened no payment page for the order. The failure is the app's
 * unless the order's newest attempt is an open one with Nexi that has no page,
 * and the app logged Nexi's answer for it.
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
