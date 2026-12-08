import { nativeApp } from "@deskohub/workspace-domain/features/account/native-app";
import {
  type PaymentReturnTarget,
  passPaymentReturnTargetParam,
} from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import { appendVercelPreviewProtectionBypass } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import { Config, Effect, Schema } from "effect";
import { httpsOriginSchema } from "../../../../shared/env/workspace-env.schema";
import type { PaymentProvider } from "./payment-provider";

/**
 * The public webhooks service's origin, when the deployment has one;
 * `makeCheckoutCallbackUrls` then points provider notifications at it. An
 * empty setting counts as unset; any other value that is not an https origin
 * is a misconfigured host and dies.
 */
export const checkoutWebhooksOrigin = Effect.gen(function* () {
  const configured = yield* Config.String("WORKSPACE_WEBHOOKS_ORIGIN").pipe(
    Config.withDefault("")
  );
  return configured.trim()
    ? yield* Schema.decodeUnknownEffect(httpsOriginSchema)(configured)
    : undefined;
}).pipe(Effect.orDie);

/**
 * The URLs a hosted payment calls back and the reservation status page.
 * `bypassSecret` is set only where the deployment sits behind Vercel
 * preview protection; Nexi callbacks and status links then carry it.
 * `webhooksOrigin` is the public webhooks service; when set, providers notify
 * it instead of the website, without the website's bypass.
 */
export const makeCheckoutCallbackUrls = ({
  origin,
  bypassSecret,
  webhooksOrigin,
}: {
  readonly origin: string | URL;
  readonly bypassSecret?: string | undefined;
  readonly webhooksOrigin?: string | URL | undefined;
}) => {
  const appendBypass = (url: URL, setBypassCookie = false) =>
    appendVercelPreviewProtectionBypass(url, bypassSecret, { setBypassCookie });
  return {
    notificationUrl: (provider: PaymentProvider) => {
      const path =
        provider === "nexi" ? "webhooks/nexi" : "webhooks/mock-payment";
      if (webhooksOrigin !== undefined) {
        return new URL(`/${path}`, webhooksOrigin).toString();
      }
      const url = new URL(`/api/${path}`, origin);
      if (provider === "nexi") appendBypass(url);
      return url.toString();
    },
    payReturnUrl: (
      locale: string,
      orderId: string,
      provider: PaymentProvider,
      outcome?: "cancelled",
      passReturnTarget?: PaymentReturnTarget
    ) => {
      const url = new URL(`/${locale}/checkout/pay/return/${orderId}`, origin);
      if (outcome) url.searchParams.set("outcome", outcome);
      if (passReturnTarget)
        url.searchParams.set(passPaymentReturnTargetParam, passReturnTarget);
      if (provider === "nexi") appendBypass(url);
      return url.toString();
    },
    /** A path, so it resolves against whichever host serves the response. */
    reservationStatusPath: (input: {
      readonly locale: string;
      readonly orderId: string;
      readonly outcome?: string | undefined;
      readonly setBypassCookie?: boolean | undefined;
    }) => {
      const url = new URL(
        `/${input.locale}/reservation/status/${input.orderId}`,
        origin
      );
      if (input.outcome && input.outcome !== "unknown")
        url.searchParams.set("outcome", input.outcome);
      appendBypass(url, input.setBypassCookie);
      return `${url.pathname}${url.search}`;
    },
    /**
     * Where an app checkout's hosted payment returns a pass purchase: its
     * status screen in the native app, or in the web app under `/app/`.
     */
    passPurchaseReturnDestination: (
      target: PaymentReturnTarget,
      orderId: string
    ) => {
      const path = `passes/purchases/${encodeURIComponent(orderId)}?after=payment`;
      if (target === "native-app") return `${nativeApp.scheme}://${path}`;
      const url = new URL(`/app/${path}`, origin);
      appendBypass(url, true);
      return url.toString();
    },
  };
};
