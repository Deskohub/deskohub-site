import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { type PaymentState, workspaceReservations } from "@/db/schema";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { DatasourceConfig } from "../config";
import {
  type WorkspaceE2EDiagnosticCode,
  type WorkspaceE2EError,
  withWorkspaceE2EDiagnosticCode,
  workspaceE2EError,
} from "../errors";
import { pollUntil } from "../polling";
import { log } from "../runtime";
import {
  workspaceE2EPollInitialIntervalMs,
  workspaceE2EPollIntervalMs,
} from "../timeouts";
import { E2EDatabase } from "./database.service";
import { runRetrySafeDatabaseOperation } from "./database-operation";

const terminalUnpaidPaymentStates: ReadonlySet<PaymentState> =
  new Set<PaymentState>(["failed", "cancelled", "expired"]);

const readDeliveryProgress = Effect.fnUntraced(function* (
  orderId: WorkspaceReservationId
) {
  const { db } = yield* E2EDatabase;
  const [progress] = yield* runRetrySafeDatabaseOperation(
    "read app delivery progress",
    db
      .select({
        paymentState: workspaceReservations.paymentState,
        fulfillmentState: workspaceReservations.fulfillmentState,
        fulfillmentFailureCode: workspaceReservations.fulfillmentFailureCode,
        reservationConfirmedAt: workspaceReservations.reservationConfirmedAt,
        confirmationEmailLocale:
          workspaceReservations.activeCustomerEmailDeliveryLocale,
      })
      .from(workspaceReservations)
      .where(eq(workspaceReservations.id, orderId))
      .limit(1)
  );
  return progress;
});

type DeliveryProgress = Effect.Success<ReturnType<typeof readDeliveryProgress>>;

type MissingDeliveryStep = {
  readonly diagnosticCode: WorkspaceE2EDiagnosticCode;
  readonly description: string;
};

/** The first step on the way to a delivered booking the app hasn't finished. */
const findMissingDeliveryStep = (
  progress: DeliveryProgress
): MissingDeliveryStep => {
  if (progress?.paymentState !== "paid") {
    return {
      diagnosticCode: "app_delivery_payment_not_recorded",
      description: `the app never recorded the payment (payment ${progress?.paymentState ?? "row missing"})`,
    };
  }
  if (progress.fulfillmentState === "not_started") {
    return {
      diagnosticCode: "app_delivery_not_started",
      description: "the app never started delivering the paid booking",
    };
  }
  if (progress.fulfillmentState === "awaiting_delivery") {
    return {
      diagnosticCode: "app_delivery_report_not_received",
      description: "the confirmation email's delivery report never arrived",
    };
  }
  if (!progress.reservationConfirmedAt) {
    return {
      diagnosticCode: "app_delivery_reservation_not_confirmed",
      description: "the app never confirmed the reservation in Dotypos",
    };
  }
  // The app pins the email's locale once the access code is issued, and
  // clears it when the provider accepts the email.
  return progress.confirmationEmailLocale
    ? {
        diagnosticCode: "app_delivery_email_not_accepted",
        description: "the confirmation email was never accepted",
      }
    : {
        diagnosticCode: "app_delivery_access_not_issued",
        description: "the app never issued the access code",
      };
};

/** Why the booking can no longer be delivered, when it can't. */
const findDeliveryStop = (
  progress: DeliveryProgress
): MissingDeliveryStep | undefined => {
  if (!progress) return undefined;
  if (terminalUnpaidPaymentStates.has(progress.paymentState)) {
    return {
      diagnosticCode: "checkout_payment_terminal_before_fulfillment",
      description: `its payment is ${progress.paymentState}`,
    };
  }
  if (progress.fulfillmentState === "failed") {
    return {
      diagnosticCode: "checkout_fulfillment_failed",
      description: `the app's delivery failed (${progress.fulfillmentFailureCode ?? "no failure code"})`,
    };
  }
  return undefined;
};

/**
 * Waits, only reading, until the app has delivered a paid booking: confirmed
 * it in Dotypos, issued the access code and sent the confirmation. Previews
 * finish on the email provider's acceptance, so nothing here may move the
 * booking along. It fails at once when the payment or the delivery failed,
 * and otherwise at `timeouts.appDelivery`, naming the step that never
 * happened. Give its case step `timeouts.appDeliveryStep`, which outlasts it.
 */
export const waitForAppDelivery = (
  config: Pick<DatasourceConfig, "timeouts">,
  orderId: WorkspaceReservationId
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.suspend(() => {
    let progress: DeliveryProgress;
    return pollUntil(
      Effect.gen(function* () {
        progress = yield* readDeliveryProgress(orderId);
        if (progress?.fulfillmentState === "fulfilled") return progress;
        const stop = findDeliveryStop(progress);
        if (stop) {
          return yield* workspaceE2EError(
            `Checkout ${orderId} can no longer be delivered: ${stop.description}`,
            {
              diagnosticCode: stop.diagnosticCode,
              operation: "wait for the app to deliver the booking",
            }
          );
        }
        return undefined;
      }),
      {
        describePending: () => findMissingDeliveryStep(progress).description,
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: `the app to deliver ${orderId}`,
        timeoutMs: config.timeouts.appDelivery,
      }
    ).pipe(
      Effect.catchIf(
        ({ reason }) => reason === "timeout",
        (timeout) =>
          Effect.fail(timeout).pipe(
            withWorkspaceE2EDiagnosticCode(
              findMissingDeliveryStep(progress).diagnosticCode
            )
          )
      ),
      Effect.andThen(
        Effect.sync(() => log("The app delivered the paid booking"))
      )
    );
  });
