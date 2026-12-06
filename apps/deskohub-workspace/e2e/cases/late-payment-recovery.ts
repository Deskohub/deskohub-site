import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { openPage, waitForPageText, waitForPageUrl } from "../browser";
import type { OpenE2EBrowserSession } from "../browser-session";
import { getWorkspaceE2EDateInterval } from "../capacity";
import type { WorkspaceE2EStepRunner } from "../case-runner";
import { completeHostedPayment } from "../checkout/hosted-payment";
import {
  prepareCheckoutPaymentAttempt,
  submitPaymentWithConnectionFallback,
} from "../checkout/payment";
import type { ReservationFormPreparation } from "../checkout/reservation-form-preparation";
import type { DatasourceConfig, WorkspaceE2EConfig } from "../config";
import { WorkspaceE2EHostedPaymentPermitService } from "../coordination/hosted-payment-permit.service";
import type { WorkspaceE2EProviderVerificationPermitService } from "../coordination/provider-verification-permit.service";
import { tryWorkspaceE2ESync, type WorkspaceE2EError } from "../errors";
import {
  markPreviewFulfillmentDeliveredForE2E,
  releaseReservationForLatePaymentRecoveryE2E,
  replayPaymentWebhook,
  requireProviderSessionRowAfterRedirect,
  validatePostgres,
  waitForLatePaymentRecoveryOutcome,
} from "../integrations/database";
import type { E2EDatabase } from "../integrations/database.service";
import {
  cancelDotyposReservation,
  validateDotypos,
  waitForCancelledDotyposReservations,
} from "../integrations/dotypos";
import { assert, log } from "../runtime";
import type { CheckoutData, CheckoutFlowState } from "../types";
import { isExpectedCheckoutStatusUrl, makeUrl, setSearchParams } from "../urls";
import { assertFulfilledStatusPage } from "./checkout";

export const latePaymentRecoveryScenarios = [
  {
    id: "payment-late-recovery-recreated",
    outcome: { state: "recovered" },
    removeAccountingSnapshot: false,
  },
  {
    id: "payment-late-recovery-refund-required",
    outcome: {
      state: "refund_required",
      failureCode: "late_payment_snapshot_unavailable",
    },
    removeAccountingSnapshot: true,
  },
] as const;

export type LatePaymentRecoveryScenario =
  (typeof latePaymentRecoveryScenarios)[number];

export const executeLatePaymentRecovery = ({
  config,
  data,
  datasourceConfig,
  runStep,
  scenario,
  openSession,
  state,
  preparation,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly datasourceConfig: DatasourceConfig;
  readonly runStep: WorkspaceE2EStepRunner;
  readonly scenario: LatePaymentRecoveryScenario;
  readonly openSession: OpenE2EBrowserSession;
  readonly state: CheckoutFlowState;
  readonly preparation: ReservationFormPreparation;
}): Effect.Effect<
  void,
  WorkspaceE2EError,
  | E2EDatabase
  | HttpClient.HttpClient
  | WorkspaceE2EHostedPaymentPermitService
  | WorkspaceE2EProviderVerificationPermitService
> =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const hostedPaymentPermit = yield* WorkspaceE2EHostedPaymentPermitService;
    state.startedAt = new Date();

    const orderId = yield* runStep({
      execute: Effect.gen(function* () {
        const browser = yield* openSession;
        return yield* prepareCheckoutPaymentAttempt({
          config,
          data,
          onOrderId: (startedOrderId) => {
            state.orderId = startedOrderId;
          },
          preparation,
          session: browser,
        });
      }),
      id: "prepare-late-payment-checkout",
      timeoutMs: config.timeouts.checkoutStart,
    });
    state.orderId = orderId;

    // The hosted session stays open while the original hold is released, so
    // the hosted-payment permit spans submission through the status page.
    const { originalDotyposReservationId, providerSessionRow } =
      yield* hostedPaymentPermit.withPermit(
        "late hosted payment recovery",
        Effect.gen(function* () {
          const hostedPaymentPage = yield* runStep({
            execute: Effect.flatMap(openSession, (browser) =>
              submitPaymentWithConnectionFallback(orderId, {
                config,
                session: browser,
              })
            ),
            id: "start-late-payment",
            timeoutMs: config.timeouts.providerTransition,
          });
          const providerSessionRow = yield* runStep({
            execute: requireProviderSessionRowAfterRedirect(orderId, {
              onRow: (row) => {
                state.checkoutRow = row;
              },
              paymentProvider: hostedPaymentPage.provider,
              timeoutMs: config.timeouts.browserAction,
            }),
            id: "read-late-payment-provider-session",
            timeoutMs: config.timeouts.datasource,
          });
          const originalDotyposReservationId = yield* tryWorkspaceE2ESync(
            "read original late-payment reservation",
            () => {
              assert(
                providerSessionRow.dotypos_reservation_id,
                "original Dotypos reservation missing"
              );
              return providerSessionRow.dotypos_reservation_id;
            }
          );

          yield* runStep({
            execute: cancelDotyposReservation(
              datasourceConfig,
              originalDotyposReservationId
            ).pipe(
              Effect.andThen(
                waitForCancelledDotyposReservations(
                  datasourceConfig,
                  [originalDotyposReservationId],
                  getWorkspaceE2EDateInterval({
                    fromDate: data.date,
                    toDate: data.date,
                  })
                )
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  state.cleanupComplete = true;
                  state.completedDotyposReservationId =
                    originalDotyposReservationId;
                })
              )
            ),
            id: "release-original-late-payment-reservation",
            timeoutMs: config.timeouts.datasource,
          });
          const releasedRow = yield* runStep({
            execute: releaseReservationForLatePaymentRecoveryE2E(
              orderId,
              providerSessionRow.payment_attempt_id,
              {
                removeAccountingSnapshot: scenario.removeAccountingSnapshot,
              }
            ),
            id: "persist-released-late-payment-state",
            timeoutMs: config.timeouts.datasource,
          });
          state.checkoutRow = releasedRow;

          yield* runStep({
            execute: Effect.flatMap(openSession, (browser) =>
              completeHostedPayment({
                config,
                data,
                hostedPaymentPage,
                session: browser,
              })
            ),
            id: "complete-late-hosted-payment",
            timeoutMs: config.timeouts.hostedPayment,
          });
          yield* runStep({
            execute: waitForPageUrl({
              description: "late-payment checkout status page",
              matches: (url) =>
                isExpectedCheckoutStatusUrl(url, config.expectedHost),
              session: openSession,
              timeoutMs: config.timeouts.providerTransition,
            }).pipe(Effect.asVoid),
            id: "reach-late-payment-status-page",
            timeoutMs: config.timeouts.providerTransition,
          });
          return { originalDotyposReservationId, providerSessionRow };
        })
      );

    yield* runStep({
      permit: "provider-verification",
      execute: replayPaymentWebhook(config, providerSessionRow).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient)
      ),
      id: "replay-late-payment-webhook",
      timeoutMs: config.timeouts.providerTransition,
    });
    const paidDatasourceConfig = {
      ...datasourceConfig,
      paymentProvider: providerSessionRow.provider,
    };
    const recoveredRow = yield* runStep({
      execute: waitForLatePaymentRecoveryOutcome(
        paidDatasourceConfig,
        orderId,
        providerSessionRow.payment_attempt_id,
        originalDotyposReservationId,
        scenario.outcome
      ),
      id: "wait-for-late-payment-recovery",
      timeoutMs: config.timeouts.datasource,
    });
    state.checkoutRow = recoveredRow;

    if (scenario.outcome.state === "refund_required") {
      yield* runStep({
        execute: Effect.gen(function* () {
          const statusUrl = yield* makeUrl(
            "build refund checkout status URL",
            `${config.baseUrl}/en-US/reservation/status/${orderId}`
          );
          yield* setSearchParams(statusUrl, { e2eAt: String(Date.now()) });
          yield* openPage(yield* openSession, config, statusUrl.toString(), {
            timeoutMs: config.timeouts.browserNavigation,
          });
        }),
        id: "open-refund-status-page",
        timeoutMs: config.timeouts.browserNavigation,
      });
      yield* runStep({
        // The customer must learn the payment will be refunded, never that a
        // paid reservation is still awaiting confirmation.
        execute: waitForPageText({
          description: "late-payment refund status copy",
          matches: (text) =>
            /We will refund your payment\./.test(text) &&
            /arrived after the reservation was no longer available/.test(
              text
            ) &&
            !/We.re finishing your reservation/.test(text),
          session: openSession,
          timeoutMs: config.timeouts.uiTransition,
        }),
        id: "assert-refund-status-page",
        timeoutMs: config.timeouts.uiTransition,
      });
      log("Late payment refund-required recovery e2e passed");
      return;
    }

    state.cleanupComplete = false;
    delete state.completedDotyposReservationId;
    yield* runStep({
      execute: markPreviewFulfillmentDeliveredForE2E(datasourceConfig, orderId),
      id: "complete-recovered-test-fulfillment",
      timeoutMs: config.timeouts.datasource,
    });
    const checkoutRow = yield* runStep({
      execute: validatePostgres(paidDatasourceConfig, data, orderId, (row) => {
        state.checkoutRow = row;
      }),
      id: "validate-recovered-postgres-state",
      timeoutMs: config.timeouts.datasource,
    });
    state.checkoutRow = checkoutRow;
    const dotyposReservation = yield* runStep({
      execute: validateDotypos(datasourceConfig, data, checkoutRow),
      id: "validate-recreated-dotypos-reservation",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        const statusUrl = yield* makeUrl(
          "build recovered checkout status URL",
          `${config.baseUrl}/${data.locale}/reservation/status/${orderId}`
        );
        yield* setSearchParams(statusUrl, { e2eAt: String(Date.now()) });
        yield* openPage(yield* openSession, config, statusUrl.toString(), {
          timeoutMs: config.timeouts.browserNavigation,
        });
      }),
      id: "open-recovered-status-page",
      timeoutMs: config.timeouts.browserNavigation,
    });
    yield* runStep({
      execute: assertFulfilledStatusPage({
        checkoutRow,
        config,
        data,
        dotyposReservation,
        orderId,
        openSession,
      }),
      id: "assert-recovered-status-page",
      timeoutMs: config.timeouts.uiTransition,
    });
    log("Late payment reservation recreation e2e passed");
  });
