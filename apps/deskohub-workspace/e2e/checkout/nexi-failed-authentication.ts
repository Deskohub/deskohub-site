import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceE2EConfig } from "../config";
import type { CheckoutRow } from "../types";
import { findInPreviewLog } from "./nexi-answer-log";
import { tookNexiChallengeRejection } from "./nexi-build-api";

/** What Nexi documents for a failed or cancelled 3-D Secure authentication. */
const documentedStatus = "THREEDS_FAILED";

/**
 * What Nexi's sandbox sometimes answers instead. Nexi documents it as a failure
 * "due to technical reasons", so it doesn't prove a failed authentication.
 */
const technicalStatus = "FAILED";

const operationsLine = 'message="Nexi selected payment operations"';

/** The result Nexi gave for the order's failed payment, as the app logged it. */
export const readLoggedFailure = (message: string, providerOrderId: string) =>
  message.includes(operationsLine) && message.includes(providerOrderId)
    ? message.match(/\\*"failedOperationResult\\*":\\*"(\w+)/)?.[1]
    : undefined;

const findLoggedFailure = (
  access: NonNullable<WorkspaceE2EConfig["previewLogs"]>,
  providerOrderId: string,
  since: Temporal.Instant
) =>
  findInPreviewLog(access, {
    prove: ({ message }) => readLoggedFailure(message, providerOrderId),
    search: providerOrderId,
    since,
  }).pipe(Effect.provide(FetchHttpClient.layer));

/**
 * The status a payment must have stored after its 3-D Secure authentication
 * failed. It is `THREEDS_FAILED`, unless Nexi took the rejection and still
 * answered `FAILED`: then the app has to store that answer.
 */
export const expectFailedAuthenticationStatus = Effect.fnUntraced(function* (
  { previewLogs }: Pick<WorkspaceE2EConfig, "previewLogs">,
  row: Pick<
    CheckoutRow,
    "last_provider_status" | "payment_attempt_created_at" | "provider_order_id"
  >,
  networkLog: string,
  findFailure: typeof findLoggedFailure = findLoggedFailure
) {
  if (
    row.last_provider_status !== technicalStatus ||
    !previewLogs ||
    !row.provider_order_id ||
    !row.payment_attempt_created_at ||
    !tookNexiChallengeRejection(networkLog)
  )
    return documentedStatus;
  const answer = yield* findFailure(
    previewLogs,
    row.provider_order_id,
    row.payment_attempt_created_at
  );
  return answer === technicalStatus ? technicalStatus : documentedStatus;
});
