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
 * never answered for, or a payment it rejected on its page but still reports
 * as under way or can't be asked about. Everything else, including a timeout without such proof, is
 * `undefined`. The case still has not passed; the code only lets
 * the run go on to its other cases.
 */
export const findNexiSandboxFailure = (error: unknown): string | undefined => {
  if (!(error instanceof WorkspaceE2EError)) return undefined;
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
 * Runs a test body so that a Nexi sandbox failure doesn't use up Playwright's
 * one allowed failure, which would stop every other case. The test ends as
 * skipped with an annotation instead. The launcher and the progress action
 * both treat that as not passed, so the run still fails.
 */
export const continueAfterNexiSandboxFailure = async (
  info: Pick<TestInfo, "annotations" | "skip">,
  body: () => Promise<void>
) => {
  try {
    await body();
  } catch (error) {
    const code = findNexiSandboxFailure(error);
    if (!code) throw error;
    info.annotations.push({
      description: code,
      type: nexiSandboxFailureAnnotation,
    });
    info.skip(true, "The Nexi sandbox stopped this case; it has not passed");
  }
};
