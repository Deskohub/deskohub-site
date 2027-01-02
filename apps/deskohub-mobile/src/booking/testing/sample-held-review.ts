import { testEmailAddress } from "@deskohub/test-email";
import { Option } from "effect";
import { startPaymentRetry } from "../checkout/checkout-machine";
import type { HeldReview } from "../checkout/held-reviews";
import type { FakeCheckout } from "./fake-checkout";

/** A booking of `checkout` left unpaid at its review, held as `orderId`. */
export const sampleHeldReview = (
  checkout: FakeCheckout,
  orderId: string
): HeldReview => {
  const request = checkout.request();
  const { state } = startPaymentRetry(
    {
      checkoutSessionId: "session-1",
      locale: request.locale,
      selection: request.selection,
      advertisedPriceToken: "",
      rememberedReferralCode: Option.none(),
    },
    {
      status: "ready",
      orderId,
      payStateToken: "token",
      expiresAt: "2099-01-01T00:00:00.000Z",
      holdExpiresAt: "2099-01-01T00:00:00.000Z",
      summary: request.quote.summary,
      earlyPerformanceConsent: {
        required: false,
        requiredFrom: "2099-01-01T00:00:00.000Z",
      },
    },
    {
      bookingFor: "self",
      contact: { name: "Alex Sample", email: testEmailAddress("alex") },
      billing: { purpose: "personal", invoice: "none" },
    }
  );
  if (state._tag !== "Review") throw new Error("expected a review");
  return { request, review: state };
};
