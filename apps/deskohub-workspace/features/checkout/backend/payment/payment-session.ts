import { makeStartPaymentSession } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-session";
import { Effect } from "effect";
import {
  type PaymentReturnTarget,
  passPaymentReturnTargetParam,
} from "@/features/checkout/payment-return-target";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import {
  getWorkspaceRuntimeCallbackOrigin,
  type WorkspaceUrlConfigError,
} from "@/shared/backend/config/workspace-url.config";
import { CheckoutError } from "../checkout/checkout-error";
import { appendVercelPreviewProtectionBypass } from "../checkout/vercel-preview-protection-bypass";
import type { PaymentProvider } from "./payment-provider";

const toCheckoutUrlError = (cause: WorkspaceUrlConfigError) =>
  Effect.fail(
    new CheckoutError({
      code: "checkout_failed",
      message: cause.message,
      cause,
    })
  );

const getCheckoutPayReturnUrl: (
  locale: Locale,
  orderId: OrderId,
  provider: PaymentProvider,
  outcome?: "cancelled",
  passReturnTarget?: PaymentReturnTarget
) => Effect.Effect<string, CheckoutError> = Effect.fn(
  "getCheckoutPayReturnUrl"
)(
  function* (locale, orderId, provider, outcome, passReturnTarget) {
    const origin = yield* getWorkspaceRuntimeCallbackOrigin;

    return yield* Effect.try({
      try: () => {
        const url = new URL(
          `/${locale}/checkout/pay/return/${orderId}`,
          origin
        );
        if (outcome) url.searchParams.set("outcome", outcome);
        if (passReturnTarget) {
          url.searchParams.set(passPaymentReturnTargetParam, passReturnTarget);
        }
        if (provider === "nexi") appendVercelPreviewProtectionBypass(url);
        return url.toString();
      },
      catch: (cause) =>
        new CheckoutError({
          code: "checkout_failed",
          message: "Payment checkout return URL could not be created.",
          cause,
        }),
    });
  },
  (effect) =>
    effect.pipe(Effect.catchTag("WorkspaceUrlConfigError", toCheckoutUrlError))
);

const getNotificationUrl = Effect.fn("getPaymentNotificationUrl")(
  function* (provider: PaymentProvider) {
    const origin = yield* getWorkspaceRuntimeCallbackOrigin;

    return yield* Effect.try({
      try: () => {
        const url = new URL(
          provider === "nexi"
            ? "/api/webhooks/nexi"
            : "/api/webhooks/mock-payment",
          origin
        );
        if (provider === "nexi") appendVercelPreviewProtectionBypass(url);
        return url.toString();
      },
      catch: (cause) =>
        new CheckoutError({
          code: "checkout_failed",
          message: "Payment checkout notification URL could not be created.",
          cause,
        }),
    });
  },
  (effect) =>
    effect.pipe(Effect.catchTag("WorkspaceUrlConfigError", toCheckoutUrlError))
);

export const startPaymentSession = makeStartPaymentSession(
  getNotificationUrl,
  getCheckoutPayReturnUrl
);
