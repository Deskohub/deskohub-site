import { nativeApp } from "@deskohub/workspace-domain/features/account/native-app";
import {
  type PaymentReturnTarget,
  passPaymentReturnTargetParam,
} from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import { appendVercelPreviewProtectionBypass } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import type { PaymentProvider } from "./payment-provider";

/**
 * The URLs a hosted payment calls back and the reservation status page.
 * `bypassSecret` is set only where the deployment sits behind Vercel
 * preview protection; Nexi callbacks and status links then carry it.
 */
export const makeCheckoutCallbackUrls = ({
  origin,
  bypassSecret,
}: {
  readonly origin: string | URL;
  readonly bypassSecret?: string | undefined;
}) => {
  const appendBypass = (url: URL, setBypassCookie = false) =>
    appendVercelPreviewProtectionBypass(url, bypassSecret, { setBypassCookie });
  return {
    notificationUrl: (provider: PaymentProvider) => {
      const url = new URL(
        provider === "nexi"
          ? "/api/webhooks/nexi"
          : "/api/webhooks/mock-payment",
        origin
      );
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
