import { NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { isEndedUnpaidPaymentState } from "@deskohub/workspace-domain/features/order/order";
import { Config, Effect, Option, Schema } from "effect";
import { logUnavailableFailure } from "../../../../shared/answer-unavailable";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";
import { isSyntheticE2EEmailRecipient } from "../../../account/auth/magic-link-policy";
import type {
  PaymentCustomer,
  PaymentProvider,
  PaymentProviderMode,
  RetriedPaymentAttempt,
} from "./payment-provider";
import {
  allowsMockPaymentProvider,
  isTestPaymentStage,
} from "./payment-provider-environment";

export const selectCheckoutPaymentProvider = (
  mode: PaymentProviderMode,
  customer: PaymentCustomer,
  retriedAttempt?: RetriedPaymentAttempt
): PaymentProvider => {
  if (mode === "mock") return "mock";
  if (
    mode === "fallback" &&
    customer.email &&
    isSyntheticE2EEmailRecipient(customer.email) &&
    retriedAttempt?.provider === "nexi" &&
    isEndedUnpaidPaymentState(retriedAttempt.state) &&
    retriedAttempt.failureCode === NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE
  ) {
    return "mock";
  }
  return "nexi";
};

const paymentProviderModeSchema = Schema.Literals(["nexi", "mock", "fallback"]);

/**
 * The running deployment's payment provider settings: whether it is a
 * protected preview that may take mock payments, the configured provider, and
 * whether mock payments are on.
 */
export const paymentProviderSettings = Effect.gen(function* () {
  const stage = yield* deploymentStageConfig;
  const bypassSecret = yield* Config.option(
    Config.String("VERCEL_AUTOMATION_BYPASS_SECRET")
  );
  const configured = yield* Config.String("WORKSPACE_PAYMENT_PROVIDER").pipe(
    Config.withDefault("")
  );
  const mode: PaymentProviderMode = configured
    ? yield* Schema.decodeUnknownEffect(paymentProviderModeSchema)(configured)
    : "nexi";
  const mockPreview = allowsMockPaymentProvider({
    VERCEL_ENV: stage,
    VERCEL_AUTOMATION_BYPASS_SECRET: Option.getOrUndefined(bypassSecret),
  });
  return {
    mockPreview,
    mode,
    mockEnabled: mockPreview && mode !== "nexi",
  } as const;
}).pipe(Effect.orDie);

/**
 * Whether this backend may start, read, settle or reopen a test payment. A
 * stage that can't be read allows none.
 */
export const testPaymentsAllowed = Config.String(
  "WORKSPACE_DEPLOYMENT_STAGE"
).pipe(
  Config.withDefault(""),
  Effect.map(isTestPaymentStage),
  Effect.catch((error) =>
    Effect.as(logUnavailableFailure("mock-payments-off", error), false)
  )
);

/** The provider a checkout asks for: the configured one only while mock payments are on. */
export const checkoutPaymentProviderMode = Effect.map(
  paymentProviderSettings,
  ({ mockEnabled, mode }): PaymentProviderMode => (mockEnabled ? mode : "nexi")
);
