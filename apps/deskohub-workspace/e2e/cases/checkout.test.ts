import "@/shared/polyfills/temporal";

import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposDiscountGroupIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import type { Customer } from "@deskohub/dotypos/generated";
import { testEmailAddress } from "@deskohub/test-email";
import { NEXI_HPP_REQUEST_NOT_SENT_STATUS } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import { workspaceE2EFullDateAllocation } from "../allocation";
import type { E2EBrowserSession } from "../browser-session";
import { makeCoworkCheckoutData } from "../checkout/data";
import {
  decideNexiSandboxRetry,
  nexiSandboxMaxRestarts,
} from "../checkout/nexi-sandbox-retry";
import { preparedReservationForm } from "../checkout/reservation-form-preparation";
import { getDatasourceConfig, type WorkspaceE2EConfig } from "../config";
import { makeWorkspaceE2EHostedPaymentPermitRecorder } from "../coordination/hosted-payment-permit.service.mock";
import { WorkspaceE2EProviderVerificationPermitServiceMock } from "../coordination/provider-verification-permit.service.mock";
import { makeTestE2EEnvironment } from "../e2e-env.test-fixture";
import {
  type WorkspaceE2EError,
  workspaceE2EError,
  workspaceE2ETimeoutError,
} from "../errors";
import { formatWorkspaceE2EFailureAnnotation } from "../github-actions";
import { E2EDatabase } from "../integrations/database.service";
import { workspaceE2ENonPaymentCaseIds } from "../playwright-checkout/case-catalog";
import { E2ETelemetryService } from "../services/telemetry";
import {
  workspaceE2ESavedPaymentCardCaseTimeout,
  workspaceE2ETimeouts,
} from "../timeouts";
import type { CheckoutData, CheckoutFlowState, CheckoutRow } from "../types";
import {
  assertFreshPaymentAttempt,
  completeHostedCheckoutPayment,
  executeCheckoutFlow,
} from "./checkout";
import {
  fixtureStep,
  hostedCheckoutRow,
  type ObservedStep,
} from "./checkout.test-utils";
import {
  makeTestE2EConfig,
  unopenedE2EDatabase,
  unreadableBrowserSession,
} from "./e2e-fixtures.test-utils";
import { makeWorkspaceE2ECases } from "./index";
import { meetingRoomE2EDurations } from "./meeting-room";

// The step contract tests fake every step, so no step may open a browser.
const unopenedBrowserSession = Effect.fail(
  workspaceE2EError("the step contract test opens no browser session")
);

const customer: Customer = {
  _cloudId: "customer-id",
  id: "customer-id",
  firstName: "Ada",
  lastName: "Lovelace",
  companyName: null,
  email: testEmailAddress("customer"),
  phone: null,
  points: null,
  flags: "0",
  display: true,
  deleted: false,
};

const checkoutRow = {
  dotypos_customer_id: DotyposCustomerIdSchema.make("dotypos-customer-id"),
  dotypos_reservation_id: DotyposReservationIdSchema.make(
    "dotypos-reservation-id"
  ),
  locale: "en-US",
  reservation_details: {
    kind: "meeting-room",
    duration: { unit: "day", amount: 1 },
  },
  reservation_id: workspaceReservationIdSchema.make("workspace-reservation-id"),
};

const wholeDayData: Pick<
  CheckoutData,
  "expectedReservationDetails" | "meetingRoom"
> = {
  expectedReservationDetails: {
    kind: "meeting-room",
    duration: { unit: "day", amount: 1 },
  },
  meetingRoom: {
    duration: { unit: "day", amount: 1 },
    startsAt: instantStringSchema.make("2027-03-27T23:00:00Z"),
    endsAt: instantStringSchema.make("2027-03-28T22:00:00Z"),
    startDateTime: "2027-03-28T00:00",
  },
};

describe("whole-day meeting-room checkout proof", () => {
  test("renders both shared email detail projections from the confirmed DST calendar day", async () => {
    const { assertWholeDayMeetingRoomEmailPreviews } = await import(
      "./checkout"
    );

    await expect(
      Effect.runPromise(
        assertWholeDayMeetingRoomEmailPreviews({
          checkoutRow,
          data: wholeDayData,
          dotyposReservation: {
            customer,
            reservedFrom: Temporal.Instant.from("2027-03-27T23:00:00Z"),
            reservedUntil: Temporal.Instant.from("2027-03-28T22:00:00Z"),
          },
        })
      )
    ).resolves.toBeUndefined();
  });

  test("rejects a confirmed interval that is not one Prague calendar day", async () => {
    const { assertWholeDayMeetingRoomEmailPreviews } = await import(
      "./checkout"
    );

    await expect(
      Effect.runPromise(
        assertWholeDayMeetingRoomEmailPreviews({
          checkoutRow,
          data: wholeDayData,
          dotyposReservation: {
            customer,
            reservedFrom: Temporal.Instant.from("2027-03-28T00:00:00Z"),
            reservedUntil: Temporal.Instant.from("2027-03-29T00:00:00Z"),
          },
        })
      )
    ).rejects.toThrow(
      "confirmed Dotypos reservation is not one Prague calendar day"
    );
  });
});

const runCheckoutFlowSteps = async (
  options: Pick<
    Parameters<typeof executeCheckoutFlow>[0],
    "verifyPostFulfillmentPaths"
  > = {}
) => {
  const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
  const observedSteps: Array<{
    readonly permit: "provider-verification" | undefined;
    readonly hosted: boolean;
    readonly id: string;
  }> = [];
  const orderId = workspaceReservationIdSchema.make(
    "019f70bd-0131-7f30-9f8a-48e768f00292"
  );
  const row = hostedCheckoutRow("checkout-attempt", "nexi-order", "nexi", {
    reservation_id: orderId,
    dotypos_customer_id: DotyposCustomerIdSchema.make("dotypos-customer-paid"),
  });
  const observe = ({ id, permit }: ObservedStep) => {
    observedSteps.push({ permit, hosted: hostedPaymentPermit.isHolding(), id });
  };
  const check = fixtureStep(observe, () => Effect.void);
  const read = fixtureStep(observe, () => Effect.succeed(row));
  const config = makeTestE2EConfig("https://workspace.example.test");
  const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
  const state: CheckoutFlowState = { data };
  const httpClientLayer = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(
          () =>
            Promise.reject(
              new Error("HTTP must not execute in the step contract test")
            ),
          { preconnect: globalThis.fetch.preconnect }
        )
      )
    )
  );

  await Effect.runPromise(
    executeCheckoutFlow(
      {
        ...options,
        config,
        data,
        datasourceConfig: getDatasourceConfig(makeTestE2EEnvironment()),
        flow: {
          id: "checkout-capacity-contract",
          toReservationPreparation: () => preparedReservationForm,
        },
        payPageSteps: () => [
          {
            execute: Effect.void,
            id: "pay-page-assertion",
            timeoutMs: workspaceE2ETimeouts.uiTransition,
          },
        ],
        openSeparateSession: () => unopenedBrowserSession,
        openSession: unopenedBrowserSession,
        runStep: (step) => step.execute,
        state,
      },
      {
        check,
        checkoutRow: read,
        dotyposReservation: fixtureStep(observe, () =>
          Effect.succeed({
            customer,
            reservedFrom: Temporal.Instant.from("2099-09-01T08:00:00Z"),
            reservedUntil: Temporal.Instant.from("2099-09-01T12:00:00Z"),
          })
        ),
        hostedPayment: {
          check,
          open: fixtureStep(observe, () =>
            Effect.succeed({
              provider: "nexi" as const,
              complete: () => Effect.void,
              restart: () =>
                Effect.die(new Error("unexpected checkout restart")),
            })
          ),
          read,
        },
        preparePayPage: fixtureStep(observe, () => Effect.succeed(orderId)),
        replayWebhook: check,
      }
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          httpClientLayer,
          hostedPaymentPermit.layer,
          unopenedE2EDatabase,
          WorkspaceE2EProviderVerificationPermitServiceMock
        )
      )
    )
  );
  return observedSteps;
};

test("holds the hosted-payment permit from Nexi submission through the status page", async () => {
  const observedSteps = await runCheckoutFlowSteps();

  expect(
    observedSteps.filter(({ hosted }) => hosted).map(({ id }) => id)
  ).toEqual([
    "start-checkout-payment",
    "read-provider-session-row",
    "complete-hosted-payment",
    "reach-checkout-status-page",
  ]);
  // The two permits never nest, so neither can wait while holding the other.
  expect(
    observedSteps.find(({ id }) => id === "replay-payment-webhook")?.hosted
  ).toBe(false);
});

test("holds the provider-verification permit only for the webhook replay", async () => {
  const observedSteps = await runCheckoutFlowSteps({
    verifyPostFulfillmentPaths: true,
  });

  expect(
    observedSteps.flatMap(({ id, permit }) =>
      permit === undefined ? [] : [{ id, permit }]
    )
  ).toEqual([
    {
      permit: "provider-verification",
      id: "replay-payment-webhook",
    },
  ]);
});

test("runs the post-fulfillment paths only for an opted-in case, after every fulfilled assertion", async () => {
  const defaultSteps = (await runCheckoutFlowSteps()).map(({ id }) => id);
  const optedInSteps = (
    await runCheckoutFlowSteps({ verifyPostFulfillmentPaths: true })
  ).map(({ id }) => id);
  const postFulfillmentSteps = optedInSteps.slice(defaultSteps.length);

  expect(optedInSteps.slice(0, defaultSteps.length)).toEqual(defaultSteps);
  expect(postFulfillmentSteps).toContain(
    "restart-reservation-after-fulfillment"
  );
  expect(postFulfillmentSteps).toContain(
    "mark-fulfillment-failed-for-support-path"
  );
  expect(defaultSteps).not.toContain("restart-reservation-after-fulfillment");
  expect(defaultSteps).not.toContain(
    "mark-fulfillment-failed-for-support-path"
  );
  // Status isolation starts from the support path's failed-fulfillment state.
  expect(optedInSteps.indexOf("assert-reservation-status-isolation")).toBe(
    optedInSteps.length - 1
  );
  expect(
    optedInSteps.indexOf("mark-fulfillment-failed-for-support-path")
  ).toBeGreaterThan(
    optedInSteps.indexOf("restart-reservation-after-fulfillment")
  );
});

describe("Nexi sandbox payment restart", () => {
  const firstRow = hostedCheckoutRow("first-attempt", "first-nexi-order");
  const retryRow = hostedCheckoutRow("retry-attempt", "retry-nexi-order");
  const secondRetryRow = hostedCheckoutRow(
    "second-retry-attempt",
    "second-retry-nexi-order"
  );
  const mockRow = hostedCheckoutRow("mock-attempt", "mock-order", "mock");
  const sandboxRejection = () =>
    workspaceE2EError("Nexi rejected the card-data save", {
      diagnosticCode: "nexi_hosted_continue_card_submission_rejected",
      operation: "Nexi control",
    });

  const payWithSteps = ({
    hostedPaymentFailures,
    mode = "nexi",
    initialProvider = "nexi",
    restarted = true,
    fellBack = true,
    savedCard = false,
    reuseRejectedAttempt = false,
  }: {
    readonly hostedPaymentFailures: Record<string, WorkspaceE2EError>;
    readonly mode?: WorkspaceE2EConfig["paymentProvider"];
    readonly initialProvider?: "nexi" | "mock";
    readonly restarted?: boolean;
    readonly fellBack?: boolean;
    readonly savedCard?: boolean;
    readonly reuseRejectedAttempt?: boolean | "retry-2-reuses-first";
  }) => {
    const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
    const stepIds: string[] = [];
    const stepsOutsidePermit: string[] = [];
    const observe = ({ id }: { readonly id: string }) => {
      stepIds.push(id);
      if (!hostedPaymentPermit.isHolding()) stepsOutsidePermit.push(id);
    };
    const paymentStep = <A>(
      execute: (id: string) => Effect.Effect<A, WorkspaceE2EError>
    ) =>
      fixtureStep(observe, (id) => {
        const failure = hostedPaymentFailures[id];
        return failure ? Effect.fail(failure) : execute(id);
      });
    const config = {
      ...makeTestE2EConfig("https://workspace.example.test"),
      paymentProvider: mode,
    };
    const data = {
      ...makeCoworkCheckoutData(config.baseUrl, "2099-09-01"),
      ...(savedCard && { savedCard: true as const }),
    };
    const result = Effect.runPromiseExit(
      completeHostedCheckoutPayment(
        {
          config,
          data,
          orderId: workspaceReservationIdSchema.make("order-id"),
          openSession: unopenedBrowserSession,
          runStep: (step) => step.execute,
          state: { data },
        },
        {
          check: paymentStep(() => Effect.void),
          open: paymentStep((id) =>
            Effect.succeed({
              provider: id.endsWith("-mock-fallback")
                ? "mock"
                : initialProvider,
              complete: () => Effect.void,
              restart: (_, restartOptions) =>
                Effect.succeed(restartOptions?.fallback ? fellBack : restarted),
            })
          ),
          read: paymentStep((id) => {
            if (id.endsWith("-retry-2"))
              return Effect.succeed(
                reuseRejectedAttempt === "retry-2-reuses-first"
                  ? firstRow
                  : secondRetryRow
              );
            if (id.endsWith("-retry"))
              return Effect.succeed(
                reuseRejectedAttempt === true ? firstRow : retryRow
              );
            if (id.endsWith("-mock-fallback")) return Effect.succeed(mockRow);
            return Effect.succeed(
              initialProvider === "mock" ? mockRow : firstRow
            );
          }),
          restart: (step) => {
            observe(step);
            const failure = hostedPaymentFailures[step.id];
            return failure ? Effect.fail(failure) : step.execute;
          },
        }
      ).pipe(
        Effect.provide(
          Layer.mergeAll(unopenedE2EDatabase, hostedPaymentPermit.layer)
        )
      )
    );
    return { result, stepIds, stepsOutsidePermit };
  };

  const failureOf = (exit: Exit.Exit<CheckoutRow, WorkspaceE2EError>) =>
    Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;

  test("a saved-card rejection fails without a new card or mock fallback", async () => {
    const rejection = sandboxRejection();
    const { result, stepIds } = payWithSteps({
      hostedPaymentFailures: { "complete-hosted-payment": rejection },
      mode: "fallback",
      savedCard: true,
    });
    expect(failureOf(await result)).toEqual(Option.some(rejection));
    expect(stepIds.at(-1)).toBe("complete-hosted-payment");
  });

  test("restarts a card-data rejection and continues with the fresh attempt", async () => {
    const { result, stepIds, stepsOutsidePermit } = payWithSteps({
      hostedPaymentFailures: { "complete-hosted-payment": sandboxRejection() },
    });

    expect(await result).toEqual(Exit.succeed(retryRow));
    // One hosted-payment permit covers the rejected attempt and its restart.
    expect(stepsOutsidePermit).toEqual([]);
    expect(stepIds).toEqual([
      "start-checkout-payment",
      "read-provider-session-row",
      "complete-hosted-payment",
      "restart-sandbox-rejected-payment",
      "start-checkout-payment-retry",
      "read-provider-session-row-retry",
      "complete-hosted-payment-retry",
      "reach-checkout-status-page-retry",
    ]);
  });

  test("restarts a second pre-authorization rejection within the same permit and keeps valid step IDs", async () => {
    const { result, stepIds, stepsOutsidePermit } = payWithSteps({
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
      },
    });

    expect(await result).toEqual(Exit.succeed(secondRetryRow));
    expect(stepsOutsidePermit).toEqual([]);
    expect(stepIds).toEqual([
      "start-checkout-payment",
      "read-provider-session-row",
      "complete-hosted-payment",
      "restart-sandbox-rejected-payment",
      "start-checkout-payment-retry",
      "read-provider-session-row-retry",
      "complete-hosted-payment-retry",
      "restart-sandbox-rejected-payment-2",
      "start-checkout-payment-retry-2",
      "read-provider-session-row-retry-2",
      "complete-hosted-payment-retry-2",
      "reach-checkout-status-page-retry-2",
    ]);
    for (const stepId of stepIds) {
      expect(
        formatWorkspaceE2EFailureAnnotation({
          caseId: "checkout-cowork-basic",
          failureKind: "error",
          outcome: "failed",
          stepId,
        })
      ).toContain(`step=${stepId}`);
    }
  });

  test("fails with the original rejection when the restart is declined", async () => {
    const rejection = sandboxRejection();
    const { result, stepIds } = payWithSteps({
      hostedPaymentFailures: { "complete-hosted-payment": rejection },
      restarted: false,
    });

    expect(failureOf(await result)).toEqual(Option.some(rejection));
    expect(stepIds.at(-1)).toBe("restart-sandbox-rejected-payment");
  });

  test("enforces the restart limit and never restarts past it", async () => {
    const finalRejection = sandboxRejection();
    const { result, stepIds } = payWithSteps({
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
        "complete-hosted-payment-retry-2": finalRejection,
      },
    });

    expect(failureOf(await result)).toEqual(Option.some(finalRejection));
    expect(
      stepIds.filter((id) => id.startsWith("restart-sandbox-rejected-payment"))
    ).toHaveLength(nexiSandboxMaxRestarts);
    expect(stepIds.at(-1)).toBe("complete-hosted-payment-retry-2");
  });

  test("uses a single mock payment after all Nexi restarts also reject", async () => {
    const { result, stepIds, stepsOutsidePermit } = payWithSteps({
      mode: "fallback",
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
        "complete-hosted-payment-retry-2": sandboxRejection(),
      },
    });
    expect(await result).toEqual(Exit.succeed(mockRow));
    expect(stepsOutsidePermit).toEqual([]);
    expect(
      stepIds.filter((id) => id.startsWith("start-checkout-payment"))
    ).toEqual([
      "start-checkout-payment",
      "start-checkout-payment-retry",
      "start-checkout-payment-retry-2",
      "start-checkout-payment-mock-fallback",
    ]);
    expect(stepIds.slice(-5)).toEqual([
      "restart-sandbox-rejected-payment-with-mock",
      "start-checkout-payment-mock-fallback",
      "read-provider-session-row-mock-fallback",
      "complete-hosted-payment-mock-fallback",
      "reach-checkout-status-page-mock-fallback",
    ]);
  });

  test("keeps a fresh checkout on Nexi in fallback mode", async () => {
    const { result, stepIds } = payWithSteps({
      mode: "fallback",
      hostedPaymentFailures: {},
    });
    expect(await result).toEqual(Exit.succeed(firstRow));
    expect(
      stepIds.filter((id) => id.startsWith("start-checkout-payment"))
    ).toEqual(["start-checkout-payment"]);
  });

  test("stops after the final Nexi rejection when fallback is denied", async () => {
    const rejection = sandboxRejection();
    const { result, stepIds } = payWithSteps({
      mode: "fallback",
      fellBack: false,
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
        "complete-hosted-payment-retry-2": rejection,
      },
    });
    expect(failureOf(await result)).toEqual(Option.some(rejection));
    expect(stepIds.at(-1)).toBe("restart-sandbox-rejected-payment-with-mock");
  });

  test.each([
    "start-checkout-payment",
    "start-checkout-payment-retry",
    "start-checkout-payment-retry-2",
    "start-checkout-payment-mock-fallback",
  ])("does not reissue ambiguous creation at %s", async (stepId) => {
    const failure = workspaceE2EError("creation response could not be decoded");
    const { result, stepIds } = payWithSteps({
      mode: "fallback",
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
        "complete-hosted-payment-retry-2": sandboxRejection(),
        [stepId]: failure,
      },
    });
    expect(failureOf(await result)).toEqual(Option.some(failure));
    expect(stepIds.at(-1)).toBe(stepId);
    expect(stepIds.filter((id) => id === stepId)).toHaveLength(1);
  });

  test("never restarts timeouts or failures that are not sandbox rejections", async () => {
    for (const failure of [
      workspaceE2ETimeoutError("Nexi continue timed out", {
        diagnosticCode: "nexi_hosted_continue_card_submission_rejected",
      }),
      workspaceE2EError("Nexi Pay control stayed disabled", {
        diagnosticCode: "nexi_hosted_pay_pay_disabled",
      }),
      workspaceE2EError("checkout row assertion failed"),
    ]) {
      const { result, stepIds } = payWithSteps({
        hostedPaymentFailures: { "complete-hosted-payment": failure },
      });

      expect(failureOf(await result)).toEqual(Option.some(failure));
      expect(stepIds).not.toContain("restart-sandbox-rejected-payment");

      const retryRun = payWithSteps({
        hostedPaymentFailures: {
          "complete-hosted-payment": sandboxRejection(),
          "complete-hosted-payment-retry": failure,
        },
      });
      expect(failureOf(await retryRun.result)).toEqual(Option.some(failure));
      expect(retryRun.stepIds).not.toContain(
        "restart-sandbox-rejected-payment-2"
      );
      expect(retryRun.stepIds.at(-1)).toBe("complete-hosted-payment-retry");
    }
  });

  // Each attempt lists where Nexi rejects it: before the Pay activation, which
  // runs `beforeAuthorization`, or after it.
  const payLate = async (
    attempts: readonly (
      | "rejected-before-pay"
      | "rejected-after-pay"
      | "paid"
    )[],
    {
      mode = "nexi",
      releaseFailure,
    }: {
      readonly mode?: WorkspaceE2EConfig["paymentProvider"];
      readonly releaseFailure?: WorkspaceE2EError;
    } = {}
  ) => {
    const events: string[] = [];
    const remaining = [...attempts];
    const config = {
      ...makeTestE2EConfig("https://workspace.example.test"),
      paymentProvider: mode,
    };
    const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
    const result = await Effect.runPromiseExit(
      completeHostedCheckoutPayment(
        {
          beforeAuthorization: (row) =>
            Effect.suspend(() => {
              events.push(`release ${row.provider_order_id}`);
              return releaseFailure ? Effect.fail(releaseFailure) : Effect.void;
            }),
          config,
          data,
          realProviderOnly: true,
          openSession: unopenedBrowserSession,
          orderId: workspaceReservationIdSchema.make("order-id"),
          runStep: (step) => step.execute,
          state: { data },
        },
        {
          check: (step) =>
            step.id.startsWith("complete-hosted-payment")
              ? step.execute
              : Effect.void,
          open: fixtureStep(
            () => undefined,
            () =>
              Effect.succeed({
                provider: "nexi" as const,
                complete: (beforeAuthorization) =>
                  Effect.gen(function* () {
                    const outcome = remaining.shift();
                    if (outcome === "rejected-before-pay")
                      return yield* sandboxRejection();
                    yield* beforeAuthorization;
                    events.push("pay");
                    if (outcome === "rejected-after-pay")
                      return yield* workspaceE2EError("Nexi payment error", {
                        diagnosticCode: "nexi_hosted_pay_provider_error_page",
                      });
                  }),
                restart: ({ authorizationRequested, error }) =>
                  Effect.sync(() => {
                    const { retry } = decideNexiSandboxRetry({
                      authorizationRequested,
                      error,
                    });
                    events.push(retry ? "restart" : "restart declined");
                    return retry;
                  }),
              })
          ),
          read: fixtureStep(
            () => undefined,
            (id) => {
              if (id.endsWith("-retry-2"))
                return Effect.succeed(secondRetryRow);
              return Effect.succeed(
                id.endsWith("-retry") ? retryRow : firstRow
              );
            }
          ),
        }
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            unopenedE2EDatabase,
            makeWorkspaceE2EHostedPaymentPermitRecorder().layer
          )
        )
      )
    );
    return { events, result };
  };

  test("restarts a late payment before its hold is released, then releases it for the fresh attempt", async () => {
    const { events, result } = await payLate([
      "rejected-before-pay",
      "rejected-before-pay",
      "paid",
    ]);

    expect(result).toEqual(Exit.succeed(secondRetryRow));
    expect(events).toEqual([
      "restart",
      "restart",
      "release second-retry-nexi-order",
      "pay",
    ]);
  });

  test("never restarts a late payment once its hold is released", async () => {
    const { events, result } = await payLate(["rejected-after-pay", "paid"]);

    expect(failureOf(result)).toMatchObject({
      value: { diagnosticCode: "nexi_hosted_pay_provider_error_page" },
    });
    expect(events).toEqual([
      "release first-nexi-order",
      "pay",
      "restart declined",
    ]);

    const afterOneRestart = await payLate([
      "rejected-before-pay",
      "rejected-after-pay",
      "paid",
    ]);
    expect(failureOf(afterOneRestart.result)).toMatchObject({
      value: { diagnosticCode: "nexi_hosted_pay_provider_error_page" },
    });
    expect(afterOneRestart.events).toEqual([
      "restart",
      "release retry-nexi-order",
      "pay",
      "restart declined",
    ]);
  });

  test("fails without paying or restarting when the late-payment release fails", async () => {
    const releaseFailure = workspaceE2EError("reservation was not released");
    const { events, result } = await payLate(["paid", "paid"], {
      releaseFailure,
    });

    expect(failureOf(result)).toEqual(Option.some(releaseFailure));
    expect(events).toEqual(["release first-nexi-order"]);
  });

  test("enforces the restart limit on a late payment and never moves it to mock", async () => {
    const { events, result } = await payLate(
      [
        "rejected-before-pay",
        "rejected-before-pay",
        "rejected-before-pay",
        "paid",
      ],
      { mode: "fallback" }
    );

    expect(failureOf(result)).toMatchObject({
      value: {
        diagnosticCode: "nexi_hosted_continue_card_submission_rejected",
      },
    });
    expect(events).toEqual(["restart", "restart"]);
  });

  // The Pay page refuses the payment, and the stored attempt says that Nexi
  // never got the request. A launch with the connection fallback goes on from
  // there, to a status page this session can't open; one without it fails.
  const launchPayment = async (
    launch:
      | "start-checkout-payment"
      | "start-checkout-payment-retry"
      | "start-checkout-payment-retry-2",
    realProviderOnly: boolean
  ) => {
    const config = {
      ...makeTestE2EConfig("https://workspace.example.test"),
      paymentProvider: "fallback" as const,
    };
    const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
    const refusedAttempt = await makeRecordingWorkspaceDatabase();
    refusedAttempt.setRows([
      [
        [
          "nexi",
          null,
          "failed",
          NEXI_HPP_REQUEST_NOT_SENT_STATUS,
          "fallback_eligible",
        ],
      ],
    ]);
    const payPage: Parameters<Parameters<E2EBrowserSession["use"]>[1]>[0] =
      Object.create({
        url: () => `${config.baseUrl}/en-US/reservation/cowork/pay`,
      });
    const refusingPayPage: E2EBrowserSession = {
      ...unreadableBrowserSession,
      use: (label, drive) =>
        label === "read browser URL"
          ? Effect.promise(() => drive(payPage))
          : Effect.fail(
              workspaceE2EError("refused", {
                diagnosticCode: "checkout_payment_not_started",
                operation: label,
              })
            ),
    };
    const { complete, restart } = {
      complete: () => Effect.fail(sandboxRejection()),
      restart: () => Effect.succeed(true),
    };
    const exit = await Effect.runPromiseExit(
      completeHostedCheckoutPayment(
        {
          config,
          data,
          openSession: Effect.succeed(refusingPayPage),
          orderId: workspaceReservationIdSchema.make(
            "018f0b50-0000-7000-8000-000000000001"
          ),
          realProviderOnly,
          runStep: (step) => step.execute,
          state: { data },
        },
        {
          open: (step) =>
            step.id === launch
              ? step.execute
              : Effect.succeed({ complete, provider: "nexi", restart }),
          read: (step) => {
            if (step.id.endsWith("-retry-2"))
              return Effect.succeed(secondRetryRow);
            return Effect.succeed(
              step.id.endsWith("-retry") ? retryRow : firstRow
            );
          },
        }
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(E2EDatabase, { db: refusedAttempt.db }),
            makeWorkspaceE2EHostedPaymentPermitRecorder().layer
          )
        )
      )
    );
    return Option.getOrUndefined(failureOf(exit) ?? Option.none());
  };

  test.each([
    "start-checkout-payment",
    "start-checkout-payment-retry",
    "start-checkout-payment-retry-2",
  ] as const)(
    "launches a real-provider-only payment without the mock connection fallback at %s",
    async (launch) => {
      expect(await launchPayment(launch, true)).toMatchObject({
        diagnosticCode: "checkout_payment_not_started",
        operation: "start checkout payment",
      });
    }
  );

  test("keeps the connection fallback for the other cases", async () => {
    expect(
      (await launchPayment("start-checkout-payment", false))?.operation
    ).toBe("open browser page");
    expect(
      (await launchPayment("start-checkout-payment-retry", false))?.operation
    ).toBe("open browser page");
    // Only the final Nexi restart observes top-level navigation for a possible
    // mock fallback on its rejection.
    expect(
      (await launchPayment("start-checkout-payment-retry-2", false))?.operation
    ).toBe("observe hosted payment navigation");
  });

  test("leaves a mock checkout failure outside the Nexi restart path", async () => {
    const rejection = sandboxRejection();
    const { result, stepIds } = payWithSteps({
      mode: "mock",
      initialProvider: "mock",
      hostedPaymentFailures: { "complete-hosted-payment": rejection },
    });
    expect(failureOf(await result)).toEqual(Option.some(rejection));
    expect(stepIds.at(-1)).toBe("complete-hosted-payment");
  });

  test("requires a fresh payment attempt and Nexi order", async () => {
    expect(() => assertFreshPaymentAttempt(firstRow, retryRow)).not.toThrow();
    expect(() =>
      assertFreshPaymentAttempt(firstRow, {
        ...retryRow,
        payment_attempt_id: firstRow.payment_attempt_id,
      })
    ).toThrow("restarted payment reused the rejected payment attempt");
    expect(() =>
      assertFreshPaymentAttempt(firstRow, {
        ...retryRow,
        provider_order_id: firstRow.provider_order_id,
      })
    ).toThrow("restarted payment reused the rejected provider order");
    const { result, stepIds } = payWithSteps({
      hostedPaymentFailures: { "complete-hosted-payment": sandboxRejection() },
      reuseRejectedAttempt: true,
    });
    expect(failureOf(await result)).toMatchObject({
      value: { operation: "assert fresh payment attempt" },
    });
    expect(stepIds.at(-1)).toBe("read-provider-session-row-retry");

    const secondRestartReuse = payWithSteps({
      hostedPaymentFailures: {
        "complete-hosted-payment": sandboxRejection(),
        "complete-hosted-payment-retry": sandboxRejection(),
      },
      reuseRejectedAttempt: "retry-2-reuses-first",
    });
    expect(failureOf(await secondRestartReuse.result)).toMatchObject({
      value: { operation: "assert fresh payment attempt" },
    });
    expect(secondRestartReuse.stepIds.at(-1)).toBe(
      "read-provider-session-row-retry-2"
    );
  });
});

describe("Workspace E2E case watchdog budgets", () => {
  test("widens watchdogs only for cases that can restart a Nexi payment and keeps base limits for non-payment cases", async () => {
    const config = makeTestE2EConfig("https://workspace.example.test");
    const datasourceConfig = getDatasourceConfig(makeTestE2EEnvironment());
    const dateAt = (dayOffset: number) =>
      Temporal.PlainDate.from("2099-05-01").add({ days: dayOffset }).toString();
    const dates = Array.from({ length: 40 }, (_, index) => dateAt(index));
    const meetingRoomSlots = meetingRoomE2EDurations.map((duration, index) => {
      const date = dateAt(50 + index);
      return {
        date,
        duration,
        endsAt: instantStringSchema.make(`${date}T12:00:00Z`),
        startDateTime: `${date}T10:00`,
        startsAt: instantStringSchema.make(`${date}T10:00:00Z`),
      };
    });
    const makeOfficeSlot = (dayOffset: number) => {
      const startsOn = dateAt(dayOffset);
      const endsOn = dateAt(dayOffset + 1);
      return {
        endsAt: instantStringSchema.make(`${endsOn}T18:00:00Z`),
        endsOn,
        seats: 2,
        startsAt: instantStringSchema.make(`${startsOn}T08:00:00Z`),
        startsOn,
      };
    };
    const makeTableSlot = (dayOffset: number) => {
      const date = dateAt(dayOffset);
      return {
        date,
        endsAt: instantStringSchema.make(`${date}T12:00:00Z`),
        endTime: "12:00",
        seats: 4,
        startsAt: instantStringSchema.make(`${date}T10:00:00Z`),
        startTime: "10:00",
      };
    };
    const httpClientLayer = FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(
          FetchHttpClient.Fetch,
          Object.assign(
            () =>
              Promise.reject(
                new Error("HTTP must not execute during case planning")
              ),
            { preconnect: globalThis.fetch.preconnect }
          )
        )
      )
    );
    const noopTelemetry = Layer.succeed(E2ETelemetryService, {
      annotateFailure: () => Effect.void,
      traceCase: ({ effect }) => effect,
      tracePhase: ({ effect }) => effect,
      traceRun: (effect) => effect,
      traceStep: ({ effect }) => effect,
    });

    const planned = await Effect.runPromise(
      makeWorkspaceE2ECases({
        allocation: workspaceE2EFullDateAllocation,
        config,
        datasourceConfig,
        flowStates: [],
        preparation: {
          customerDiscountGroup: {
            basisPoints: 1000,
            id: DotyposDiscountGroupIdSchema.make("discount-group-1"),
          },
          discounts: {
            availableBasicDates: dates,
            availablePlusDates: dates,
            availableReservedDeskDates: dates,
          },
          meetingRoom: { slots: meetingRoomSlots },
          office: {
            slot: makeOfficeSlot(80),
            urlStateSlot: makeOfficeSlot(85),
          },
          table: {
            slot: makeTableSlot(90),
            urlStateSlot: makeTableSlot(95),
          },
        },
        traceConstruction: false,
      }).pipe(Effect.provide(Layer.mergeAll(httpClientLayer, noopTelemetry)))
    );

    const byId = new Map(planned.map((testCase) => [testCase.id, testCase]));
    const {
      authDelivery,
      checkoutCase,
      customerMcpCase,
      nexiSandboxRestartBudget,
      paidCheckoutCase,
      paymentAuthenticationFailedCase,
      paymentTerminalCase,
      zeroTotalCheckoutCase,
    } = workspaceE2ETimeouts;

    // Base checkout watchdog stays at 6 minutes; saved-card never restarts.
    expect(checkoutCase).toBe(6 * 60_000);
    expect(paidCheckoutCase).toBe(checkoutCase + nexiSandboxRestartBudget);
    expect(paymentAuthenticationFailedCase).toBe(12 * 60_000);
    expect(workspaceE2ESavedPaymentCardCaseTimeout()).toBe(23 * 60_000);

    // Every planned non-payment case keeps its un-widened base limit.
    const expectedNonPaymentBaseTimeouts: Partial<Record<string, number>> = {
      "calendar-sale-pricing-changes": checkoutCase * 2,
      "checkout-signed-out-verification": checkoutCase + authDelivery,
      "customer-discount-changes-before-payment": checkoutCase,
      "discount-code-already-redeemed": zeroTotalCheckoutCase + checkoutCase,
      "discount-code-capacity-reached": zeroTotalCheckoutCase + checkoutCase,
      "discount-code-customer-ineligible": checkoutCase,
      "discount-code-expires-before-payment": checkoutCase,
      "discount-code-unknown": checkoutCase,
      "meeting-room-reservation-replacement": checkoutCase,
      "referral-auto-linked-sign-in": checkoutCase,
      "referral-checkout-code-entry": checkoutCase,
      "referral-profile-completion-checkout": checkoutCase,
      "referral-profile-completion-unusable-link": checkoutCase,
      "referral-referrer-screen": checkoutCase,
      "referral-share-link-checkout": checkoutCase,
      "reservation-link-meeting-room-unknown-code-en-US": checkoutCase,
      "reservation-link-meeting-room-zero-total-cs-CZ": checkoutCase,
      "reservation-link-meeting-room-zero-total-en-US": checkoutCase,
      "reservation-replacement": checkoutCase,
      "voucher-reuse-and-exhaustion": checkoutCase * 2,
    };
    for (const caseId of workspaceE2ENonPaymentCaseIds) {
      const expected = expectedNonPaymentBaseTimeouts[caseId];
      if (expected !== undefined) {
        expect(byId.get(caseId)?.timeoutMs).toBe(expected);
      }
    }

    // Injected terminal cases do not restart Nexi and keep 4 minutes.
    expect(byId.get("payment-cancelled")?.timeoutMs).toBe(paymentTerminalCase);
    expect(byId.get("payment-meeting-room-cancelled")?.timeoutMs).toBe(
      paymentTerminalCase
    );

    // Restart-eligible paid cases receive only the restart budget they need.
    for (const singlePaymentCaseId of [
      "checkout-all-discounts",
      "checkout-calendar-sale",
      "checkout-cowork-basic",
      "checkout-discount-code",
      "checkout-meeting-room-paid-one-hour",
      "checkout-meeting-room-paid-whole-day",
      "checkout-office-paid-multi-day",
      "checkout-referral-someone-else",
      "checkout-table-paid",
      "checkout-voucher-full-usage",
    ]) {
      expect(byId.get(singlePaymentCaseId)?.timeoutMs).toBe(paidCheckoutCase);
    }
    expect(byId.get("checkout-agent-booking")?.timeoutMs).toBe(
      paidCheckoutCase + customerMcpCase
    );
    expect(byId.get("payment-late-recovery-recreated")?.timeoutMs).toBe(
      checkoutCase * 2 + nexiSandboxRestartBudget
    );
    expect(byId.get("payment-late-recovery-refund-required")?.timeoutMs).toBe(
      checkoutCase * 2 + nexiSandboxRestartBudget
    );
    expect(byId.get("payment-authentication-failed")?.timeoutMs).toBe(
      paymentAuthenticationFailedCase
    );
  });
});
