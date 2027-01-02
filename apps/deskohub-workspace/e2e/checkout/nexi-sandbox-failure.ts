import type { TestInfo } from "@playwright/test";
import {
  parseNexiHostedPaymentDiagnosticCode,
  WorkspaceE2EError,
} from "../errors";
import { classifyNexiSandboxRejection } from "./nexi-sandbox-retry";

/** Marks a test the Nexi sandbox stopped; its description is the code. */
export const nexiSandboxFailureAnnotation = "nexi-sandbox-failure";

/**
 * The diagnostic code of a case failure the Nexi sandbox itself showed: its
 * own error page, its rejected card save, its hosted page stuck after a 5xx
 * from Nexi during this payment or blank without the script Nexi didn't
 * deliver, a payment session it answered with a 5xx without an error code or
 * never answered for, a confirmed outage checking a previous payment, or a
 * payment it rejected on its page but still reports as under way. Everything
 * else, including a timeout without such proof, is `undefined`. The case still
 * has not passed. The code only lets the run go on to its other cases.
 */
export const findNexiSandboxFailure = (error: unknown): string | undefined => {
  if (
    !(error instanceof WorkspaceE2EError) ||
    error.cleanupFailure !== undefined
  )
    return undefined;
  const rejection = classifyNexiSandboxRejection(error);
  if (rejection) return rejection.diagnosticCode;
  const { diagnosticCode } = error;
  const pageState = parseNexiHostedPaymentDiagnosticCode(diagnosticCode)?.state;
  return diagnosticCode === "nexi_order_lookup_unavailable" ||
    diagnosticCode === "nexi_payment_session_unanswered" ||
    diagnosticCode === "nexi_payment_session_unavailable" ||
    diagnosticCode === "nexi_rejected_payment_unsettled" ||
    pageState === "provider_script_missing" ||
    pageState === "provider_server_error"
    ? diagnosticCode
    : undefined;
};

/**
 * The original Nexi sandbox diagnostic code when a case body stopped on the
 * Nexi sandbox and its cleanup also failed. The test still fails so the
 * cleanup failure is never swallowed, while the report keeps the original
 * Nexi reason alongside it.
 */
const findOriginalNexiSandboxFailure = (error: unknown): string | undefined =>
  error instanceof WorkspaceE2EError && error.cleanupFailure !== undefined
    ? findNexiSandboxFailure(error.cause)
    : undefined;

/**
 * Runs a test body so that a Nexi sandbox failure doesn't use up Playwright's
 * one allowed failure, which would stop every other case. The test ends as
 * skipped with an annotation instead. The launcher and the progress action
 * both treat that as not passed, so the run still fails. When cleanup also
 * failed, the annotation preserves the original Nexi reason while the error is
 * rethrown so the cleanup failure is always reported.
 */
export const continueAfterNexiSandboxFailure = async (
  info: Pick<TestInfo, "annotations" | "skip">,
  body: () => Promise<void>
) => {
  try {
    await body();
  } catch (error) {
    const code = findNexiSandboxFailure(error);
    if (code) {
      info.annotations.push({
        description: code,
        type: nexiSandboxFailureAnnotation,
      });
      info.skip(true, "The Nexi sandbox stopped this case; it has not passed");
      return;
    }
    const originalCode = findOriginalNexiSandboxFailure(error);
    if (originalCode) {
      info.annotations.push({
        description: originalCode,
        type: nexiSandboxFailureAnnotation,
      });
    }
    throw error;
  }
};
