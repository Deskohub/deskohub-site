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
import { pollUntil } from "../polling";
import { parseUrl } from "../runtime";
import {
  type WorkspaceE2ETimeouts,
  workspaceE2EPollIntervalMs,
} from "../timeouts";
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
 * Whether the app answered a retry with "the payment may still settle". The
 * sandbox can show its own error page and leave the authorization `PENDING`;
 * the runner has ended the app's attempt by then, but Nexi has not. An answer
 * that never comes, can't be read or says anything else is `false`. An action
 * that failed is kept with its request, so its log can say why.
 */
const observeRetryAnswer = (session: E2EBrowserSession) =>
  session.use("observe payment retry answer", async (page) => {
    const observation: { failed?: FailedRequest; settling: boolean } = {
      settling: false,
    };
    const statusPath = new URL(page.url()).pathname;
    page.on("response", async (response) => {
      if (
        response.request().method() !== "POST" ||
        new URL(response.url()).pathname !== statusPath
      )
        return;
      const body = await response.text().catch(() => "");
      if (body.includes(settlingAnswer)) observation.settling = true;
      if (body.includes(failedAnswer)) {
        observation.failed = {
          at: Temporal.Now.instant(),
          vercelId: response.headers()["x-vercel-id"],
        };
      }
    });
    return observation;
  });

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
    const answer = afterSandboxRejection
      ? yield* observeRetryAnswer(session)
      : { failed: undefined, settling: false };
    yield* activateHydratedElement(session, retryPaymentSelector, {
      timeoutMs: timeouts.uiTransition,
    });
    const payPage = waitForPageUrl({
      description: `${label} retried on the same order's Pay page`,
      matches: (url) => isRetryPayUrl(url, orderId),
      session,
      timeoutMs: timeouts.uiTransition,
    });
    const stillSettling = pollUntil(
      Effect.sync(() => answer.settling || undefined),
      {
        intervalMs: workspaceE2EPollIntervalMs.browser,
        label: "unsettled Nexi payment",
        timeoutMs: timeouts.uiTransition,
      }
    ).pipe(
      Effect.catch(() => Effect.never),
      Effect.andThen(
        Effect.fail(
          workspaceE2EError(
            "Nexi rejected the payment on its page but still reports it as under way, so the app may not start another",
            {
              diagnosticCode: "nexi_rejected_payment_unsettled",
              operation: "restart sandbox-rejected payment",
            }
          )
        )
      )
    );
    const failed = pollUntil(
      Effect.sync(() => answer.failed),
      {
        intervalMs: workspaceE2EPollIntervalMs.browser,
        label: "failed payment retry",
        timeoutMs: timeouts.uiTransition,
      }
    ).pipe(
      Effect.catch(() => Effect.never),
      Effect.flatMap((request) => findOutage(previewLogs, request)),
      Effect.flatMap((outage) =>
        Effect.fail(
          workspaceE2EError(
            outage
              ? "Nexi could not say what became of the rejected payment, so the app may not start another"
              : "The app failed to restart the rejected payment",
            {
              ...(outage && {
                diagnosticCode: "nexi_order_lookup_unavailable",
              }),
              operation: "restart sandbox-rejected payment",
            }
          )
        )
      )
    );
    yield* afterSandboxRejection
      ? Effect.raceAllFirst([payPage, stillSettling, failed])
      : payPage;
    yield* waitForPageCondition(
      session,
      `${label} retry asks for the terms again`,
      (selector) => document.querySelector(selector) !== null,
      "#checkout-pay-legal-consent",
      { timeoutMs: timeouts.uiTransition }
    );
  });
