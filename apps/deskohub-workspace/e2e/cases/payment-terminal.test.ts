import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { makeCoworkCheckoutData } from "../checkout/data";
import {
  decideNexiSandboxRetry,
  nexiSandboxMaxRestarts,
} from "../checkout/nexi-sandbox-retry";
import { preparedReservationForm } from "../checkout/reservation-form-preparation";
import { makeWorkspaceE2EHostedPaymentPermitRecorder } from "../coordination/hosted-payment-permit.service.mock";
import { type WorkspaceE2EError, workspaceE2EError } from "../errors";
import type { CheckoutFlowState, PaymentTerminalScenario } from "../types";
import {
  fixtureStep,
  hostedCheckoutRow,
  type ObservedStep,
} from "./checkout.test-utils";
import {
  makeTestE2EConfig,
  unopenedE2EDatabase,
} from "./e2e-fixtures.test-utils";
import { assertPaymentTerminalPath } from "./payment-terminal";

const injectedFailure: PaymentTerminalScenario = {
  failureCode: "workspace_e2e_nexi_failed",
  id: "payment-injected-failure",
  providerStatus: "DECLINED",
  state: "failed",
  titlePattern: /failed/,
  trigger: "injected",
};

const hostedAuthenticationFailure: PaymentTerminalScenario = {
  ...injectedFailure,
  failureCode: "nexi_payment_failed",
  id: "payment-authentication-failed",
  providerStatus: "THREEDS_FAILED",
  trigger: "hosted_failure",
};

const runUntilStatusPage = async (scenario: PaymentTerminalScenario) => {
  const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
  const observedSteps: Array<{
    readonly permit: "provider-verification" | undefined;
    readonly hosted: boolean;
    readonly id: string;
  }> = [];
  const orderId = workspaceReservationIdSchema.make(
    "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd71"
  );
  const stop = workspaceE2EError("stop after the terminal status page");
  const observe = ({ id, permit }: ObservedStep) => {
    observedSteps.push({ permit, hosted: hostedPaymentPermit.isHolding(), id });
  };
  const check = fixtureStep(observe, (id) =>
    id === "assert-failed-status-page" ? Effect.fail(stop) : Effect.void
  );
  const config = makeTestE2EConfig("https://workspace.example.test");
  const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
  const state: CheckoutFlowState = { data };

  const exit = await Effect.runPromiseExit(
    assertPaymentTerminalPath(
      {
        config,
        data,
        openSession: Effect.fail(
          workspaceE2EError("the step contract test opens no browser session")
        ),
        runStep: (step) => step.execute,
        scenario,
        state,
        preparation: preparedReservationForm,
      },
      {
        check,
        preparePayPage: fixtureStep(observe, () => Effect.succeed(orderId)),
        startHostedPayment: fixtureStep(observe, () =>
          Effect.succeed("nexi" as const)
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
          read: fixtureStep(observe, () =>
            Effect.succeed(
              hostedCheckoutRow("terminal-attempt", "nexi-terminal-order")
            )
          ),
        },
      }
    ).pipe(
      Effect.provide(
        Layer.mergeAll(unopenedE2EDatabase, hostedPaymentPermit.layer)
      )
    )
  );

  expect(Exit.isFailure(exit)).toBe(true);
  expect(hostedPaymentPermit.isHolding()).toBe(false);
  expect(state.orderId).toBe(orderId);
  return observedSteps;
};

test("holds the hosted-payment permit from submission through the injected terminal state", async () => {
  expect(await runUntilStatusPage(injectedFailure)).toEqual([
    { permit: undefined, hosted: false, id: "prepare-checkout-pay-page" },
    { permit: undefined, hosted: true, id: "start-hosted-payment" },
    { permit: undefined, hosted: true, id: "prepare-failed-payment-state" },
    { permit: undefined, hosted: false, id: "assert-failed-status-page" },
  ]);
});

test("holds the hosted-payment permit through the real Nexi return of a failed authentication", async () => {
  expect(await runUntilStatusPage(hostedAuthenticationFailure)).toEqual([
    { permit: undefined, hosted: false, id: "prepare-checkout-pay-page" },
    { permit: undefined, hosted: true, id: "start-checkout-payment" },
    { permit: undefined, hosted: true, id: "read-provider-session-row" },
    { permit: undefined, hosted: true, id: "complete-hosted-payment" },
    { permit: undefined, hosted: true, id: "reach-checkout-status-page" },
    { permit: undefined, hosted: false, id: "assert-failed-status-page" },
  ]);
});

test("gives both hosted payments of payment-authentication-failed their own pre-authorization restart budget", async () => {
  const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
  const orderId = workspaceReservationIdSchema.make(
    "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd71"
  );
  const config = makeTestE2EConfig("https://workspace.example.test");
  const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
  const state: CheckoutFlowState = { data };
  const observedSteps: string[] = [];
  const stopAfterSecondPayment = workspaceE2EError(
    "stop before polling retried payment"
  );
  const sandboxRejection = () =>
    workspaceE2EError("Nexi rejected the card-data save", {
      diagnosticCode: "nexi_hosted_continue_provider_error_page",
      operation: "Nexi control",
    });

  let attemptIndex = 0;
  // Each of the two hosted payments rejects `nexiSandboxMaxRestarts` times
  // before succeeding on its final allowed try.
  const phaseOutcomes: Array<"reject" | "pass"> = [
    ...Array.from({ length: nexiSandboxMaxRestarts }, () => "reject" as const),
    "pass",
    ...Array.from({ length: nexiSandboxMaxRestarts }, () => "reject" as const),
    "pass",
  ];
  const observe = ({ id }: ObservedStep) => {
    observedSteps.push(id);
  };

  const exit = await Effect.runPromiseExit(
    assertPaymentTerminalPath(
      {
        config,
        data,
        openSession: Effect.fail(
          workspaceE2EError("the step contract test opens no browser session")
        ),
        runStep: (step) => {
          observedSteps.push(step.id);
          if (step.id === "validate-retried-payment") {
            return Effect.fail(stopAfterSecondPayment);
          }
          return step.execute;
        },
        scenario: hostedAuthenticationFailure,
        state,
        preparation: preparedReservationForm,
      },
      {
        check: fixtureStep(observe, () => Effect.void),
        preparePayPage: fixtureStep(observe, () => Effect.succeed(orderId)),
        hostedPayment: {
          check: fixtureStep(observe, (id) => {
            if (!id.startsWith("complete-hosted-payment")) return Effect.void;
            return phaseOutcomes.shift() === "reject"
              ? Effect.fail(sandboxRejection())
              : Effect.void;
          }),
          open: fixtureStep(observe, () =>
            Effect.succeed({
              provider: "nexi" as const,
              complete: () => Effect.void,
              restart: ({ authorizationRequested, error }) =>
                Effect.sync(
                  () =>
                    decideNexiSandboxRetry({ authorizationRequested, error })
                      .retry
                ),
            })
          ),
          read: fixtureStep(observe, () => {
            attemptIndex += 1;
            return Effect.succeed(
              hostedCheckoutRow(
                `attempt-${attemptIndex}`,
                `nexi-order-${attemptIndex}`
              )
            );
          }),
        },
      }
    ).pipe(
      Effect.provide(
        Layer.mergeAll(unopenedE2EDatabase, hostedPaymentPermit.layer)
      )
    )
  );

  expect(
    Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
  ).toEqual(Option.some(stopAfterSecondPayment));
  expect(hostedPaymentPermit.isHolding()).toBe(false);
  expect(
    observedSteps.filter((id) =>
      id.startsWith("restart-sandbox-rejected-payment")
    )
  ).toEqual([
    "restart-sandbox-rejected-payment",
    "restart-sandbox-rejected-payment-2",
    "restart-sandbox-rejected-payment",
    "restart-sandbox-rejected-payment-2",
  ]);
});

test.each([
  [
    "post-authorization",
    workspaceE2EError("Nexi returned an error page after 3DS", {
      diagnosticCode: "nexi_hosted_return_provider_error_page",
      operation: "Nexi return control",
    }),
  ],
  [
    "non-Nexi",
    workspaceE2EError("checkout status assertion failed", {
      operation: "assert checkout status",
    }),
  ],
] as const)(
  "stops payment-authentication-failed on a %s failure in the retried payment without restarting",
  async (_kind, secondPaymentFailure: WorkspaceE2EError) => {
    const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
    const orderId = workspaceReservationIdSchema.make(
      "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd71"
    );
    const config = makeTestE2EConfig("https://workspace.example.test");
    const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
    const state: CheckoutFlowState = { data };
    const observedSteps: string[] = [];
    let hostedCompletions = 0;
    let attemptIndex = 0;
    const observe = ({ id }: ObservedStep) => {
      observedSteps.push(id);
    };

    const exit = await Effect.runPromiseExit(
      assertPaymentTerminalPath(
        {
          config,
          data,
          openSession: Effect.fail(
            workspaceE2EError("the step contract test opens no browser session")
          ),
          runStep: (step) => {
            observedSteps.push(step.id);
            return step.execute;
          },
          scenario: hostedAuthenticationFailure,
          state,
          preparation: preparedReservationForm,
        },
        {
          check: fixtureStep(observe, () => Effect.void),
          preparePayPage: fixtureStep(observe, () => Effect.succeed(orderId)),
          hostedPayment: {
            check: fixtureStep(observe, (id) => {
              if (!id.startsWith("complete-hosted-payment")) return Effect.void;
              hostedCompletions += 1;
              return hostedCompletions === 1
                ? Effect.void
                : Effect.fail(secondPaymentFailure);
            }),
            open: fixtureStep(observe, () =>
              Effect.succeed({
                provider: "nexi" as const,
                complete: () => Effect.void,
                restart: ({ authorizationRequested, error }) =>
                  Effect.sync(
                    () =>
                      decideNexiSandboxRetry({ authorizationRequested, error })
                        .retry
                  ),
              })
            ),
            read: fixtureStep(observe, () => {
              attemptIndex += 1;
              return Effect.succeed(
                hostedCheckoutRow(
                  `attempt-${attemptIndex}`,
                  `nexi-order-${attemptIndex}`
                )
              );
            }),
          },
        }
      ).pipe(
        Effect.provide(
          Layer.mergeAll(unopenedE2EDatabase, hostedPaymentPermit.layer)
        )
      )
    );

    expect(
      Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
    ).toEqual(Option.some(secondPaymentFailure));
    expect(hostedPaymentPermit.isHolding()).toBe(false);
    expect(
      observedSteps.filter((id) => id.startsWith("start-checkout-payment"))
    ).toEqual(["start-checkout-payment", "start-checkout-payment"]);
  }
);

test("enforces the pre-authorization restart limit in the retried payment of payment-authentication-failed", async () => {
  const hostedPaymentPermit = makeWorkspaceE2EHostedPaymentPermitRecorder();
  const orderId = workspaceReservationIdSchema.make(
    "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd71"
  );
  const config = makeTestE2EConfig("https://workspace.example.test");
  const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
  const state: CheckoutFlowState = { data };
  const observedSteps: string[] = [];
  const finalRejection = workspaceE2EError("Nexi rendered an error page", {
    diagnosticCode: "nexi_hosted_continue_provider_error_page",
    operation: "Nexi control",
  });
  let hostedCompletions = 0;
  let attemptIndex = 0;
  const observe = ({ id }: ObservedStep) => {
    observedSteps.push(id);
  };

  const exit = await Effect.runPromiseExit(
    assertPaymentTerminalPath(
      {
        config,
        data,
        openSession: Effect.fail(
          workspaceE2EError("the step contract test opens no browser session")
        ),
        runStep: (step) => {
          observedSteps.push(step.id);
          return step.execute;
        },
        scenario: hostedAuthenticationFailure,
        state,
        preparation: preparedReservationForm,
      },
      {
        check: fixtureStep(observe, () => Effect.void),
        preparePayPage: fixtureStep(observe, () => Effect.succeed(orderId)),
        hostedPayment: {
          check: fixtureStep(observe, (id) => {
            if (!id.startsWith("complete-hosted-payment")) return Effect.void;
            hostedCompletions += 1;
            // Phase 1 passes on its first try; Phase 2 rejects on every try.
            return hostedCompletions === 1
              ? Effect.void
              : Effect.fail(finalRejection);
          }),
          open: fixtureStep(observe, () =>
            Effect.succeed({
              provider: "nexi" as const,
              complete: () => Effect.void,
              restart: ({ authorizationRequested, error }) =>
                Effect.sync(
                  () =>
                    decideNexiSandboxRetry({ authorizationRequested, error })
                      .retry
                ),
            })
          ),
          read: fixtureStep(observe, () => {
            attemptIndex += 1;
            return Effect.succeed(
              hostedCheckoutRow(
                `attempt-${attemptIndex}`,
                `nexi-order-${attemptIndex}`
              )
            );
          }),
        },
      }
    ).pipe(
      Effect.provide(
        Layer.mergeAll(unopenedE2EDatabase, hostedPaymentPermit.layer)
      )
    )
  );

  expect(
    Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
  ).toEqual(Option.some(finalRejection));
  expect(hostedPaymentPermit.isHolding()).toBe(false);
  expect(
    observedSteps.filter((id) =>
      id.startsWith("restart-sandbox-rejected-payment")
    )
  ).toHaveLength(nexiSandboxMaxRestarts);
  expect(observedSteps.at(-1)).toBe("complete-hosted-payment-retry-2");
});
