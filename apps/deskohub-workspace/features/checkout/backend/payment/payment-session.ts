import {
  checkoutWebhooksOrigin,
  makeCheckoutCallbackUrls,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/checkout-callback-urls";
import { makeStartPaymentSession } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-session";
import { Effect } from "effect";
import type { PaymentReturnTarget } from "@/features/checkout/payment-return-target";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import {
  getWorkspaceRuntimeCallbackOrigin,
  type WorkspaceUrlConfigError,
} from "@/shared/backend/config/workspace-url.config";
import { CheckoutError } from "../checkout/checkout-error";
import { vercelPreviewProtectionBypassSecret } from "../checkout/vercel-preview-protection-bypass";
import type { PaymentProvider } from "./payment-provider";

const toCheckoutUrlError = (cause: WorkspaceUrlConfigError) =>
  Effect.fail(
    new CheckoutError({
      code: "checkout_failed",
      message: cause.message,
      cause,
    })
  );

const callbackUrls = Effect.fn("getPaymentCallbackUrls")(
  function* () {
    const origin = yield* getWorkspaceRuntimeCallbackOrigin;
    return makeCheckoutCallbackUrls({
      origin,
      bypassSecret: yield* vercelPreviewProtectionBypassSecret,
      webhooksOrigin: yield* checkoutWebhooksOrigin,
    });
  },
  (effect) =>
    effect.pipe(Effect.catchTag("WorkspaceUrlConfigError", toCheckoutUrlError))
);

const buildUrl = (build: () => string) =>
  Effect.try({
    try: build,
    catch: (cause) =>
      new CheckoutError({
        code: "checkout_failed",
        message: "Payment checkout callback URL could not be created.",
        cause,
      }),
  });

const getCheckoutPayReturnUrl = (
  locale: Locale,
  orderId: OrderId,
  provider: PaymentProvider,
  outcome?: "cancelled",
  passReturnTarget?: PaymentReturnTarget
): Effect.Effect<string, CheckoutError> =>
  Effect.flatMap(callbackUrls(), (urls) =>
    buildUrl(() =>
      urls.payReturnUrl(locale, orderId, provider, outcome, passReturnTarget)
    )
  );

const getNotificationUrl = (
  provider: PaymentProvider
): Effect.Effect<string, CheckoutError> =>
  Effect.flatMap(callbackUrls(), (urls) =>
    buildUrl(() => urls.notificationUrl(provider))
  );

export const startPaymentSession = makeStartPaymentSession(
  getNotificationUrl,
  getCheckoutPayReturnUrl
);
