import type { Request } from "@playwright/test";
import { Effect } from "effect";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  activateHydratedElement,
  waitForPageCondition,
  waitForPageUrl,
} from "../browser";
import type { E2EBrowserSession } from "../browser-session";
import type { WorkspaceE2EConfig } from "../config";
import { type WorkspaceE2EError, workspaceE2EError } from "../errors";
import { parseUrl } from "../runtime";
import type { WorkspaceE2ETimeouts } from "../timeouts";
import {
  type FailedRequest,
  findNexiLookupOutage,
} from "./nexi-payment-retry-refusal";

/** The status page control that pays the same order again. */
export const retryPaymentSelector = "#checkout-status-try-payment-again";

/** Whether a URL is the same order's Pay page a payment retry opens. */
const isRetryPayUrl = (value: string, orderId: WorkspaceReservationId) => {
  const url = parseUrl(value);
  const urlOrderId = url?.searchParams.get("orderId");
  return (
    url?.pathname.endsWith("/checkout/pay") === true &&
    (urlOrderId === null || urlOrderId === orderId)
  );
};

// The status page's answer when Nexi still lists the payment as under way. The
// app then rightly starts no second payment, and the page stays where it is.
const settlingAnswer = '"state":"payment_settling"';
// The action's answer when it failed instead of deciding.
const failedAnswer = '"serverError":';

/**
 * A refused retry leaves the browser on the status page. Observe requests
 * from this point on so an earlier action arriving late cannot decide the retry.
 * An absent or unreadable answer leaves the normal Pay page deadline in force.
 */
const observeRetryAnswer = (session: E2EBrowserSession) =>
  Effect.acquireRelease(
    session.use("observe payment retry answer", async (page) => {
      const status = new URL(page.url());
      const answer = Promise.withResolvers<FailedRequest | "settling">();
      const onRequest = async (request: Request) => {
        if (request.method() !== "POST") return;
        const url = new URL(request.url());
        if (url.origin !== status.origin || url.pathname !== status.pathname)
          return;
        const response = await request.response().catch(() => null);
        if (!response) return;
        const body = await response.text().catch(() => "");
        if (body.includes(settlingAnswer)) {
          answer.resolve("settling");
        } else if (body.includes(failedAnswer)) {
          answer.resolve({
            at: Temporal.Now.instant(),
            vercelId: response.headers()["x-vercel-id"],
          });
        }
      };
      page.on("request", onRequest);
      return {
        refusal: Effect.promise(() => answer.promise),
        dispose: () => {
          page.off("request", onRequest);
        },
      };
    }),
    ({ dispose }) => Effect.sync(dispose)
  );

/**
 * Pays the same order again from its status page: "Try payment again" opens
 * that order's Pay page, which asks for the terms again.
 */
export const retryPaymentInPlace = ({
  afterSandboxRejection = false,
  findOutage = findNexiLookupOutage,
  label,
  orderId,
  previewLogs,
  session,
  timeouts,
}: {
  /**
   * The runner ended an attempt Nexi's sandbox had just rejected. Only then is
   * "may still settle" Nexi's failure; for an attempt the app ended itself,
   * the same answer stays a failure of ours.
   */
  readonly afterSandboxRejection?: boolean;
  readonly findOutage?: typeof findNexiLookupOutage;
  /** What is retried, for step descriptions. */
  readonly label: string;
  readonly orderId: WorkspaceReservationId;
  readonly previewLogs?: WorkspaceE2EConfig["previewLogs"];
  readonly session: E2EBrowserSession;
  readonly timeouts: Pick<WorkspaceE2ETimeouts, "uiTransition">;
}): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const { refusal } = yield* observeRetryAnswer(session);
    yield* activateHydratedElement(session, retryPaymentSelector, {
      timeoutMs: timeouts.uiTransition,
    });
    const payPage = waitForPageUrl({
      description: `${label} retried on the same order's Pay page`,
      matches: (url) => isRetryPayUrl(url, orderId),
      session,
      timeoutMs: timeouts.uiTransition,
    });
    const answer = yield* Effect.raceFirst(
      payPage.pipe(Effect.asVoid),
      refusal
    );
    if (answer === "settling") {
      return yield* workspaceE2EError(
        afterSandboxRejection
          ? "Nexi rejected the payment on its page but still reports it as under way, so the app may not start another"
          : "The previous payment may still settle, so the app may not start another",
        {
          ...(afterSandboxRejection && {
            diagnosticCode: "nexi_rejected_payment_unsettled",
          }),
          operation: "retry payment",
        }
      );
    }
    if (answer) {
      const outage = yield* findOutage(previewLogs, answer);
      return yield* workspaceE2EError(
        outage
          ? "Nexi could not confirm the previous payment's status, so the app may not start another"
          : "The app failed to retry the payment",
        {
          ...(outage && { diagnosticCode: "nexi_order_lookup_unavailable" }),
          operation: "retry payment",
        }
      );
    }
    yield* waitForPageCondition(
      session,
      `${label} retry asks for the terms again`,
      (selector) => document.querySelector(selector) !== null,
      "#checkout-pay-legal-consent",
      { timeoutMs: timeouts.uiTransition }
    );
  }).pipe(Effect.scoped);
