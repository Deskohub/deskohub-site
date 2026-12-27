import { Effect } from "effect";
import type { E2EBrowserSession } from "../browser-session";
import type { WorkspaceE2EConfig } from "../config";
import type { WorkspaceE2EError } from "../errors";
import { assert } from "../runtime";
import type { CheckoutData } from "../types";
import { readMockHostedPaymentUrl } from "./mock-payment-url";
import { completeNexiHostedPayment } from "./nexi-hosted-payment";
import {
  type HostedPaymentPage,
  waitForReturnedPaymentTabToClose,
} from "./payment";

export const completeHostedPayment = <R = never>({
  beforeAuthorization = Effect.void,
  config,
  data,
  hostedPaymentPage,
  outcome = "approved",
  session,
}: {
  /** Runs just before the provider is asked to authorize the payment. */
  readonly beforeAuthorization?: Effect.Effect<void, WorkspaceE2EError, R>;
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly hostedPaymentPage: HostedPaymentPage;
  readonly outcome?: "approved" | "declined";
  readonly session: E2EBrowserSession;
}): Effect.Effect<void, WorkspaceE2EError, R> => {
  const { baseUrl, timeouts } = config;
  if (hostedPaymentPage.provider === "nexi") {
    return completeNexiHostedPayment({
      beforeAuthorization,
      challengeOutcome: outcome === "approved" ? "authenticated" : "failed",
      data,
      hostedPaymentPage,
      session,
      timeouts,
    });
  }
  const name =
    outcome === "approved" ? "Approve test payment" : "Decline test payment";
  const submit = session
    .use("submit mock hosted payment", async (page) => {
      assert(
        page === hostedPaymentPage.page &&
          readMockHostedPaymentUrl(page.url(), [baseUrl]),
        "mock payment page must be on the exact preview origin"
      );
      await page
        .getByRole("button", { exact: true, name })
        .click({ timeout: timeouts.browserAction });
    })
    .pipe(
      Effect.andThen(
        waitForReturnedPaymentTabToClose({
          hostedPaymentPage,
          session,
          timeoutMs: timeouts.providerTransition,
        })
      )
    );
  return Effect.andThen(beforeAuthorization, submit);
};
