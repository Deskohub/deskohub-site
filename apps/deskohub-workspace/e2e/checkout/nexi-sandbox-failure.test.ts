import { expect, mock, test } from "bun:test";
import {
  type WorkspaceE2EDiagnosticCode,
  workspaceE2EError,
  workspaceE2ETimeoutError,
} from "../errors";
import {
  continueAfterNexiSandboxFailure,
  findNexiSandboxFailure,
  nexiSandboxFailureAnnotation,
} from "./nexi-sandbox-failure";

const failureWith = (diagnosticCode?: WorkspaceE2EDiagnosticCode) =>
  workspaceE2EError("Synthetic failure", {
    ...(diagnosticCode ? { diagnosticCode } : undefined),
    operation: "test",
  });

test("recognizes the failures the Nexi sandbox itself shows", () => {
  for (const code of [
    "nexi_hosted_card_entry_provider_server_error",
    "nexi_hosted_continue_provider_error_page",
    "nexi_hosted_return_provider_error_page",
    "nexi_hosted_continue_card_submission_rejected",
    "nexi_hosted_continue_provider_server_error",
    "nexi_hosted_pay_provider_server_error",
    "nexi_hosted_pay_provider_script_missing",
    "nexi_order_lookup_unavailable",
    "nexi_payment_session_unanswered",
    "nexi_payment_session_unavailable",
    "nexi_rejected_payment_unsettled",
  ] as const) {
    expect(findNexiSandboxFailure(failureWith(code))).toBe(code);
  }
});

test("leaves every other failure to stop the run", () => {
  for (const error of [
    failureWith(),
    failureWith("nexi_hosted_card_entry_card_entry_incomplete"),
    failureWith("nexi_hosted_continue_card_entry_incomplete"),
    failureWith("nexi_hosted_continue_card_entry_ready"),
    failureWith("nexi_hosted_pay_card_entry_ready"),
    failureWith("nexi_hosted_pay_pay_enabled"),
    failureWith("nexi_hosted_pay_snapshot_unavailable"),
    failureWith("nexi_payment_session_refused"),
    failureWith("checkout_payment_not_started"),
    workspaceE2ETimeoutError("start payment"),
    new Error("nexi_hosted_continue_provider_error_page"),
    undefined,
  ]) {
    expect(findNexiSandboxFailure(error)).toBeUndefined();
  }
});

test("never skips a Nexi sandbox failure whose cleanup also failed, while keeping the original Nexi annotation", async () => {
  const original = failureWith("nexi_hosted_continue_provider_error_page");
  const combined = workspaceE2EError("case failed and its cleanup failed", {
    cause: original,
    cleanupFailure: new Error("cleanup failed"),
    diagnosticCode: "nexi_hosted_continue_provider_error_page",
    operation: "test",
  });

  expect(findNexiSandboxFailure(combined)).toBeUndefined();

  const annotations: { description?: string; type: string }[] = [];
  const skip = mock(() => undefined);
  let thrown: unknown;
  try {
    await continueAfterNexiSandboxFailure({ annotations, skip }, async () => {
      throw combined;
    });
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBe(combined);
  expect(skip).not.toHaveBeenCalled();
  expect(annotations).toEqual([
    {
      description: "nexi_hosted_continue_provider_error_page",
      type: nexiSandboxFailureAnnotation,
    },
  ]);
});

test("rethrows a combined non-Nexi body failure and cleanup failure without adding a Nexi annotation", async () => {
  const original = failureWith("checkout_payment_not_started");
  const combined = workspaceE2EError("case failed and its cleanup failed", {
    cause: original,
    cleanupFailure: new Error("cleanup failed"),
    diagnosticCode: "checkout_payment_not_started",
    operation: "test",
  });

  const annotations: { description?: string; type: string }[] = [];
  const skip = mock(() => undefined);
  let thrown: unknown;
  try {
    await continueAfterNexiSandboxFailure({ annotations, skip }, async () => {
      throw combined;
    });
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBe(combined);
  expect(skip).not.toHaveBeenCalled();
  expect(annotations).toEqual([]);
});
