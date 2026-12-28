import { runWorkerLatePaymentReconciliation } from "@deskohub/workspace-backend/workers/late-payment-reconciliation-live";
import { defineSweep, schedulerCronRoute } from "./worker-routes";

/**
 * The late-payment fallback, invoked by the `workspace-late-payments` Cloud
 * Scheduler job. It queues stalled recoveries again, asks the payment
 * provider about card payments that ended unpaid, and has the bank statement
 * read for QR payments whose window closed. Its layer, and with it every
 * provider config, is built per run.
 */
export const latePaymentsSweep = (
  run: typeof runWorkerLatePaymentReconciliation = runWorkerLatePaymentReconciliation
) =>
  defineSweep({
    path: "/api/cron/workspace/late-payments",
    failureMessage: "Late payment reconciliation failed",
    input: () => ({ now: Temporal.Now.instant() }),
    run,
  });

export const latePaymentsRoute = (
  ...args: Parameters<typeof latePaymentsSweep>
) => schedulerCronRoute(latePaymentsSweep(...args));
